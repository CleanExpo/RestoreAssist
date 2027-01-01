/**
 * RA-8843 / D-032 / D-033 — the live app runs the production jobs itself on
 * time, GitHub's calls are the backup, no slot runs twice, and the alarm sounds
 * only when nothing runs at all.
 *
 * Real Postgres and the real route handlers: the injected fetch dispatches to
 * them, so the claim header and the slot gate are exercised end to end. Only
 * outbound email is replaced. Only Date is faked, so the database driver keeps
 * real timers; Prisma fills now() defaults from that same clock.
 *
 * Races are forced as in runner-claim.integration.test.ts: each chosen read is
 * held until a second one has returned, or HOLD_MS passes.
 */
import {
  afterAll,
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";
import pg from "pg";
import { NextRequest } from "next/server";

const sendEmail = vi.hoisted(() => vi.fn());
vi.mock("@/lib/email-send", () => ({ sendEmail }));
vi.mock("@/lib/email", async (importActual) => ({
  ...(await importActual<typeof import("@/lib/email")>()),
  sendTrialExpiringEmail: vi.fn(),
  sendWinbackEmail: vi.fn(),
  sendPricingSetupReminderEmail: vi.fn(),
}));

import { GET as cronWatchdog } from "@/app/api/cron/cron-watchdog/route";
import { GET as invoiceReminders } from "@/app/api/cron/invoice-reminders/route";
import { GET as foundingTrial } from "@/app/api/cron/founding-trial/route";
import { GET as foundingTrialOwed } from "@/app/api/cron/founding-trial-owed/route";
import { GET as pricingSetupReminders } from "@/app/api/cron/pricing-setup-reminders/route";
import { GET as retryFailedWebhooks } from "@/app/api/cron/retry-failed-webhooks/route";
import { GET as storageMirror } from "@/app/api/cron/storage-mirror/route";
import { GET as storageMirrorRecovery } from "@/app/api/cron/storage-mirror-recovery/route";
import { GET as syncInvoices } from "@/app/api/cron/sync-invoices/route";
import { GET as syncXeroPayments } from "@/app/api/cron/sync-xero-payments/route";
import { GET as trialReminders } from "@/app/api/cron/trial-reminders/route";
import { GET as winback } from "@/app/api/cron/winback/route";
import { sweepDeadLetters } from "@/lib/lifecycle/subscribers/mirror-recovery";
import { prisma } from "@/lib/prisma";
import {
  BACKUP_CLAIM_HEADER,
  BACKUP_REFUSAL_REASON,
  backupClaimId,
  backupJobName,
  externalCallId,
  lastTickRun,
  purgeOldClaims,
  slotStart,
} from "../cron-slots";
import {
  PRODUCTION_ENABLED,
  PRODUCTION_ORIGIN,
  PRODUCTION_TICK_SCHEDULE,
  dueProductionCrons,
} from "../production-schedule";
import { runSchedulerBackup } from "../scheduler-backup";
import {
  SCHEDULER_ALERT_JOB,
  checkProductionScheduler,
} from "../scheduler-deadman";

const SECRET = "fake-cron-secret-for-tests";
const HOLD_MS = 1_500;
const ALL_PATHS = PRODUCTION_ENABLED.map((cron) => cron.path).sort();

const ROUTES: Record<string, (request: NextRequest) => Promise<Response>> = {
  "cron-watchdog": cronWatchdog,
  "invoice-reminders": invoiceReminders,
  "founding-trial": foundingTrial,
  "founding-trial-owed": foundingTrialOwed,
  "pricing-setup-reminders": pricingSetupReminders,
  "retry-failed-webhooks": retryFailedWebhooks,
  "storage-mirror": storageMirror,
  "storage-mirror-recovery": storageMirrorRecovery,
  "sync-invoices": syncInvoices,
  "sync-xero-payments": syncXeroPayments,
  "trial-reminders": trialReminders,
  winback,
};

/** A quarter-hour slot start at which every tick cadence is due. */
const NOON = Date.parse("2097-03-10T12:00:00.000Z");
const at = (minutes: number) => new Date(NOON + minutes * 60_000);
const clock = (minutes: number) => vi.setSystemTime(at(minutes));

function cronRequest(url: string | URL, headers: Record<string, string> = {}) {
  return new NextRequest(url, {
    method: "GET",
    headers: { authorization: `Bearer ${SECRET}`, ...headers },
  });
}

/** A call from outside the app, as the GitHub workflow makes it. */
async function github(path: string, headers: Record<string, string> = {}) {
  const response = await ROUTES[path](
    cronRequest(`${PRODUCTION_ORIGIN}/api/cron/${path}`, headers),
  );
  return { status: response.status, body: await response.json() };
}

async function githubTick() {
  const due = dueProductionCrons(PRODUCTION_TICK_SCHEDULE, new Date());
  if (!due.ok) throw new Error(due.error);
  for (const job of due.jobs) {
    expect((await github(job.path)).status, job.path).toBe(200);
  }
}

/** GitHub last ticked three hours before noon, then stopped. */
async function stoppedScheduler() {
  clock(-180);
  await githubTick();
  clock(0);
}

/** The app calling its own public address, answered by the real handlers. */
function appFetch(answers: Record<string, () => Response> = {}) {
  const calls: string[] = [];
  const send = (async (input: URL, init: RequestInit) => {
    const url = new URL(input);
    expect(url.origin).toBe(PRODUCTION_ORIGIN);
    const path = url.pathname.replace("/api/cron/", "");
    calls.push(path);
    if (answers[path]) return answers[path]();
    return ROUTES[path](cronRequest(url, init.headers as never));
  }) as unknown as typeof fetch;
  return { send, calls };
}

/** A tick job run left in the audit table, with no outside call recorded. */
async function tickRunAt(minutes: number) {
  await prisma.cronJobRun.create({
    data: {
      jobName: "sync-xero-payments",
      status: "completed",
      startedAt: at(minutes),
    },
  });
}

const claims = () =>
  prisma.cronJobRun.findMany({
    where: { jobName: { in: ALL_PATHS.map(backupJobName) } },
    select: { jobName: true, status: true, errorMessage: true },
    take: 200,
  });

const runsSince = (jobName: string, minutes: number) =>
  prisma.cronJobRun.count({
    where: { jobName, startedAt: { gte: at(minutes) } },
  });

const alarmEmails = () =>
  sendEmail.mock.calls.filter(([email]) =>
    email.subject.includes("production scheduler has stopped"),
  );

type QueryFn = (...args: unknown[]) => unknown;

/** Hold each matching read until a second has returned, or HOLD_MS. */
function holdReads(matches: (text: string, values: unknown[]) => boolean) {
  const original = pg.Client.prototype.query as unknown as QueryFn;
  const prototype = pg.Client.prototype as unknown as { query: QueryFn };
  const waiters: Array<() => void> = [];
  const held = {
    reads: 0,
    restore: () => {
      prototype.query = original;
    },
  };
  const bothRead = () =>
    new Promise<void>((resolve) => {
      if (held.reads >= 2) return resolve();
      waiters.push(resolve);
      setTimeout(resolve, HOLD_MS);
    });
  prototype.query = function (this: unknown, ...args: unknown[]) {
    const query = args[0] as { text?: unknown; values?: unknown } | undefined;
    const values = (query?.values ?? args[1]) as unknown[] | undefined;
    if (
      typeof query?.text !== "string" ||
      !/^\s*SELECT\b/i.test(query.text) ||
      !matches(query.text, Array.isArray(values) ? values : [])
    ) {
      return original.apply(this, args);
    }
    const callback =
      typeof args[args.length - 1] === "function"
        ? (args.pop() as (err: unknown, res?: unknown) => void)
        : undefined;
    const result = (original.apply(this, args) as Promise<unknown>).then(
      async (res) => {
        held.reads += 1;
        if (held.reads >= 2) waiters.splice(0).forEach((go) => go());
        await bothRead();
        return res;
      },
    );
    if (!callback) return result;
    result.then(
      (res) => callback(null, res),
      (err) => callback(err),
    );
    return undefined;
  };
  return held;
}

/** The read of one slot's claim row, by the backup and by the gate alike. */
const holdClaimReads = (path: string) =>
  holdReads(
    (text, values) =>
      text.includes('"CronJobRun"') &&
      values.some(
        (value) =>
          typeof value === "string" &&
          value.startsWith(`${backupJobName(path)}:`),
      ),
  );

describe.skipIf(!process.env.DATABASE_URL)(
  "production scheduler backup on real Postgres (RA-8843)",
  () => {
    async function clear() {
      await prisma.cronJobRun.deleteMany({
        where: {
          jobName: {
            in: [
              SCHEDULER_ALERT_JOB,
              ...ALL_PATHS,
              ...ALL_PATHS.map(externalCallId),
              ...ALL_PATHS.map(backupJobName),
            ],
          },
        },
      });
    }

    beforeEach(async () => {
      vi.useFakeTimers({ toFake: ["Date"] });
      clock(0);
      vi.stubEnv("CRON_SECRET", SECRET);
      vi.stubEnv("CRON_ALERT_EMAIL", "ops@example.com");
      vi.stubGlobal("fetch", () => {
        throw new Error("External network denied");
      });
      vi.spyOn(console, "error").mockImplementation(() => {});
      vi.spyOn(console, "log").mockImplementation(() => {});
      sendEmail.mockReset();
      sendEmail.mockResolvedValue("message-1");
      await clear();
    });

    afterEach(() => {
      vi.useRealTimers();
      vi.unstubAllEnvs();
      vi.unstubAllGlobals();
      vi.restoreAllMocks();
    });

    afterAll(async () => {
      await clear();
      await prisma.$disconnect();
    });

    it("dispatches to every enabled route", () => {
      expect(Object.keys(ROUTES).sort()).toEqual(ALL_PATHS);
    });

    it("GitHub stopped: the app fires every due job and the alarm stays quiet", async () => {
      await stoppedScheduler();
      const app = appFetch();

      const fired = await runSchedulerBackup(app.send);

      expect([...fired].sort()).toEqual(ALL_PATHS);
      expect([...app.calls].sort()).toEqual(ALL_PATHS);
      const rows = await claims();
      expect(rows).toHaveLength(ALL_PATHS.length);
      expect(rows.filter((row) => row.status !== "completed")).toEqual([]);
      // The jobs themselves ran: runCronJob recorded them at noon.
      for (const jobName of [
        "sync-xero-payments",
        "retry-failed-webhooks",
        "sync-invoices",
        "cron-watchdog",
        "trial-reminders",
        "founding-trial",
        "founding-trial-owed",
        "winback",
        "pricing-setup-reminders",
        "invoice-reminders",
      ]) {
        expect(await runsSince(jobName, 0), jobName).toBe(1);
      }
      // D-033: the app's own runs are the scheduler running.
      await expect(checkProductionScheduler(new Date())).resolves.toBe("alive");
      expect(alarmEmails()).toHaveLength(0);
    });

    it("GitHub on time: the app runs only the slots GitHub has not", async () => {
      await githubTick();
      for (const path of ALL_PATHS) {
        const cron = PRODUCTION_ENABLED.find((c) => c.path === path);
        if (!cron?.cadence.startsWith("daily@")) continue;
        // GitHub's call really ran the job; an arrival alone would not count.
        const call = await github(path);
        expect(call.status, path).toBe(200);
        expect(call.body.status, path).toBe("completed");
        expect(await runsSince(path, 0), path).toBe(1);
      }
      const app = appFetch();

      clock(5);
      await expect(runSchedulerBackup(app.send)).resolves.toEqual([]);
      expect(await claims()).toEqual([]);

      // The next quarter hour nobody has called: the app runs it at once.
      clock(15);
      const tick = dueProductionCrons(PRODUCTION_TICK_SCHEDULE, new Date());
      if (!tick.ok) throw new Error(tick.error);
      const fired = await runSchedulerBackup(app.send);
      expect([...fired].sort()).toEqual(
        tick.jobs.map((job) => job.path).sort(),
      );
      await expect(checkProductionScheduler(new Date())).resolves.toBe("alive");
    });

    it("runs a daily job from its own hour, not two hours later", async () => {
      // 19:02 UTC: pricing-setup-reminders (daily@19) ran yesterday, in the
      // slot that ended at 19:00 today.
      const nineteen = Date.parse("2097-03-10T19:00:00.000Z");
      await prisma.cronJobRun.create({
        data: {
          jobName: "pricing-setup-reminders",
          status: "completed",
          startedAt: new Date(nineteen - 23 * 60 * 60_000),
        },
      });
      vi.setSystemTime(new Date(nineteen + 2 * 60_000));

      const fired = await runSchedulerBackup(appFetch().send);

      expect(fired).toContain("pricing-setup-reminders");
      expect(
        await prisma.cronJobRun.count({
          where: {
            jobName: "pricing-setup-reminders",
            startedAt: { gte: new Date(nineteen) },
          },
        }),
      ).toBe(1);
    });

    it("a daily job whose call failed is tried again, three attempts at most", async () => {
      const failing = appFetch({
        "trial-reminders": () => new Response("down", { status: 503 }),
      });
      const attempts: boolean[] = [];
      for (const minutes of [0, 5, 10, 15, 20, 25, 30]) {
        clock(minutes);
        const fired = await runSchedulerBackup(failing.send);
        attempts.push(fired.includes("trial-reminders"));
      }

      // Ten minutes apart, three in all.
      expect(attempts).toEqual([true, false, true, false, true, false, false]);
      expect(await runsSince("trial-reminders", 0)).toBe(0);
      // A later call that works is not refused by the spent claim.
      expect((await github("trial-reminders")).body.status).toBe("completed");
    });

    it("a daily job answered skipped is tried again once the earlier run ends", async () => {
      // trial-reminders is daily@22. A run of the previous slot, started at
      // 21:59, is still going when the 22:00 slot opens.
      const ten = Date.parse("2097-03-10T22:00:00.000Z");
      const earlier = await prisma.cronJobRun.create({
        data: {
          jobName: "trial-reminders",
          status: "running",
          startedAt: new Date(ten - 60_000),
        },
      });
      vi.setSystemTime(new Date(ten + 60_000));
      const app = appFetch();
      expect(await runSchedulerBackup(app.send)).toContain("trial-reminders");
      const newSlot = { gte: new Date(ten) };
      expect(
        await prisma.cronJobRun.count({
          where: { jobName: "trial-reminders", startedAt: newSlot },
        }),
      ).toBe(0);

      await prisma.cronJobRun.update({
        where: { id: earlier.id },
        data: { status: "completed", completedAt: new Date(ten + 90_000) },
      });
      // The skipped answer was a success to the scheduler, so the claim says
      // completed; the missing run row is what lets the slot be tried again.
      vi.setSystemTime(new Date(ten + 6 * 60_000));
      expect(await runSchedulerBackup(app.send)).not.toContain(
        "trial-reminders",
      );
      vi.setSystemTime(new Date(ten + 12 * 60_000));
      expect(await runSchedulerBackup(app.send)).toContain("trial-reminders");
      expect(
        await prisma.cronJobRun.count({
          where: {
            jobName: "trial-reminders",
            status: "completed",
            startedAt: newSlot,
          },
        }),
      ).toBe(1);
    });

    it("a daily claim whose outcome was never recorded is tried again when no run started", async () => {
      const ten = Date.parse("2097-03-10T22:00:00.000Z");
      // Let through by the gate at 22:01, then the outcome write was lost.
      await prisma.cronJobRun.create({
        data: {
          id: backupClaimId("trial-reminders", new Date(ten)),
          jobName: backupJobName("trial-reminders"),
          status: "running",
          metadata: "accepted",
          startedAt: new Date(ten + 60_000),
        },
      });

      vi.setSystemTime(new Date(ten + 5 * 60_000));
      expect(await runSchedulerBackup(appFetch().send)).not.toContain(
        "trial-reminders",
      );
      vi.setSystemTime(new Date(ten + 12 * 60_000));
      expect(await runSchedulerBackup(appFetch().send)).toContain(
        "trial-reminders",
      );
      expect(
        await prisma.cronJobRun.count({
          where: {
            jobName: "trial-reminders",
            startedAt: { gte: new Date(ten) },
          },
        }),
      ).toBe(1);
    });

    it("a daily job that started and failed is not run again by the app", async () => {
      const ten = Date.parse("2097-03-10T22:00:00.000Z");
      await prisma.cronJobRun.create({
        data: {
          id: backupClaimId("trial-reminders", new Date(ten)),
          jobName: backupJobName("trial-reminders"),
          status: "failed",
          metadata: "accepted",
          startedAt: new Date(ten + 60_000),
        },
      });
      // The job began (its run row) and its completion write failed.
      await prisma.cronJobRun.create({
        data: {
          jobName: "trial-reminders",
          status: "failed",
          startedAt: new Date(ten + 61_000),
        },
      });

      vi.setSystemTime(new Date(ten + 30 * 60_000));
      expect(await runSchedulerBackup(appFetch().send)).not.toContain(
        "trial-reminders",
      );
      expect(
        await prisma.cronJobRun.count({
          where: {
            jobName: "trial-reminders",
            startedAt: { gte: new Date(ten) },
          },
        }),
      ).toBe(1);
    });

    it("a start dated ahead of now does not keep the alarm quiet", async () => {
      await tickRunAt(-180);
      await tickRunAt(24 * 60);

      await expect(lastTickRun(new Date())).resolves.toEqual(at(-180));
      await expect(checkProductionScheduler(new Date())).resolves.toBe(
        "alerted",
      );
    });

    it("claims older than fourteen days are removed and newer ones kept", async () => {
      for (const days of [15, 13]) {
        const startedAt = at(-days * 24 * 60);
        await prisma.cronJobRun.create({
          data: {
            id: backupClaimId("sync-xero-payments", startedAt),
            jobName: backupJobName("sync-xero-payments"),
            status: "completed",
            startedAt,
          },
        });
      }

      await expect(purgeOldClaims(new Date())).resolves.toBe(1);
      const kept = await prisma.cronJobRun.findMany({
        where: { jobName: backupJobName("sync-xero-payments") },
        select: { startedAt: true },
      });
      expect(kept).toEqual([{ startedAt: at(-13 * 24 * 60) }]);
    });

    it("two instances at once fire each job slot once", async () => {
      await stoppedScheduler();
      const app = appFetch();
      const held = holdClaimReads("sync-xero-payments");

      try {
        await Promise.all([
          runSchedulerBackup(app.send),
          runSchedulerBackup(app.send),
        ]);
      } finally {
        held.restore();
      }

      expect(held.reads).toBeGreaterThanOrEqual(2);
      expect([...app.calls].sort()).toEqual(ALL_PATHS);
      expect(await claims()).toHaveLength(ALL_PATHS.length);
      // The second instance sees the claim; it does not collide with it.
      expect(console.error).not.toHaveBeenCalledWith(
        expect.stringContaining("did not run"),
        expect.anything(),
      );
    });

    it("a GitHub call arriving as the backup claims runs the job once", async () => {
      await stoppedScheduler();
      const app = appFetch();
      const held = holdClaimReads("sync-xero-payments");

      let call: Awaited<ReturnType<typeof github>>;
      try {
        [, call] = await Promise.all([
          runSchedulerBackup(app.send),
          github("sync-xero-payments"),
        ]);
      } finally {
        held.restore();
      }

      expect(held.reads).toBeGreaterThanOrEqual(1);
      const githubRan = call.body.reason !== BACKUP_REFUSAL_REASON;
      const backupRan = app.calls.includes("sync-xero-payments");
      expect([githubRan, backupRan].filter(Boolean)).toHaveLength(1);
    });

    it("a late GitHub call does not repeat a slot the backup ran", async () => {
      await stoppedScheduler();
      await runSchedulerBackup(appFetch().send);
      clock(7);

      // A quarter-hour job, one with no CronJobRun row, and a daily one.
      for (const path of [
        "sync-xero-payments",
        "storage-mirror",
        "trial-reminders",
      ]) {
        const call = await github(path);
        expect(call.status, path).toBe(200);
        expect(call.body, path).toMatchObject({
          status: "skipped",
          reason: BACKUP_REFUSAL_REASON,
        });
      }
      expect(await runsSince("sync-xero-payments", 0)).toBe(1);
      expect(await runsSince("trial-reminders", 0)).toBe(1);

      clock(15);
      expect((await github("sync-xero-payments")).body.status).toBe(
        "completed",
      );
    });

    it("an outside call uses only its own slot and never stands the app down", async () => {
      await stoppedScheduler();
      await runSchedulerBackup(appFetch().send);
      clock(7);
      expect((await github("sync-xero-payments")).body.status).toBe("skipped");

      clock(15);
      const app = appFetch();
      await expect(runSchedulerBackup(app.send)).resolves.toContain(
        "sync-xero-payments",
      );
      expect(app.calls).toContain("sync-xero-payments");
    });

    it("the alarm sounds when nothing has run, and the app's own runs end it", async () => {
      await tickRunAt(-180);
      await expect(lastTickRun()).resolves.toEqual(at(-180));
      await expect(checkProductionScheduler(new Date())).resolves.toBe(
        "alerted",
      );

      const first = await runSchedulerBackup(appFetch().send);
      expect(first).toContain("sync-xero-payments");
      expect(await runsSince("sync-xero-payments", 0)).toBe(1);

      clock(20);
      await expect(lastTickRun()).resolves.toEqual(at(0));
      await expect(checkProductionScheduler(new Date())).resolves.toBe("alive");
    });

    it("with no backup claim a GitHub call runs as before", async () => {
      for (const minutes of [0, 1]) {
        clock(minutes);
        const call = await github("sync-xero-payments");
        expect(call.body).toMatchObject({ success: true, status: "completed" });
      }
      expect((await github("storage-mirror")).body.success).toBe(true);

      expect(await runsSince("sync-xero-payments", 0)).toBe(2);
      const sightings = await prisma.cronJobRun.findMany({
        where: { jobName: externalCallId("sync-xero-payments") },
        select: { id: true, startedAt: true },
        take: 5,
      });
      expect(sightings).toEqual([
        { id: externalCallId("sync-xero-payments"), startedAt: at(1) },
      ]);
    });

    it("a deploy is not a stopped scheduler, and runs the slot nobody has run", async () => {
      await tickRunAt(-10);
      await expect(checkProductionScheduler(new Date())).resolves.toBe("alive");
      const app = appFetch();

      await expect(runSchedulerBackup(app.send)).resolves.toContain(
        "sync-xero-payments",
      );

      expect(await runsSince("sync-xero-payments", 0)).toBe(1);
      await expect(checkProductionScheduler(new Date())).resolves.toBe("alive");
    });

    it("a failed backup run does not block GitHub", async () => {
      await stoppedScheduler();
      const app = appFetch({
        "sync-xero-payments": () =>
          new Response("response body that is never kept", { status: 503 }),
        "retry-failed-webhooks": () => {
          throw new DOMException("gave up", "TimeoutError");
        },
      });

      const fired = await runSchedulerBackup(app.send);

      // One failure starves nothing.
      expect([...fired].sort()).toEqual(ALL_PATHS);
      const failed = (await claims()).filter((row) => row.status === "failed");
      expect(
        failed.map((row) => [row.jobName, row.errorMessage]).sort(),
      ).toEqual([
        [backupJobName("retry-failed-webhooks"), "TimeoutError"],
        [backupJobName("sync-xero-payments"), "HTTP 503"],
      ]);
      const logged = JSON.stringify([
        vi.mocked(console.log).mock.calls,
        vi.mocked(console.error).mock.calls,
      ]);
      expect(logged).not.toContain(SECRET);
      expect(logged).not.toContain("never kept");

      clock(5);
      for (const path of ["sync-xero-payments", "retry-failed-webhooks"]) {
        expect((await github(path)).body.status, path).toBe("completed");
      }
    });

    it("a claim left running stops refusing after ten minutes", async () => {
      const slot = slotStart("daily@22", new Date());
      const id = backupClaimId("trial-reminders", slot);
      await prisma.cronJobRun.create({
        data: {
          id,
          jobName: backupJobName("trial-reminders"),
          status: "running",
          startedAt: at(0),
        },
      });

      clock(9);
      expect((await github("trial-reminders")).body.status).toBe("skipped");
      clock(11);
      expect((await github("trial-reminders")).body.status).toBe("completed");
      // Once an outside call may run, the stale claim may not.
      const late = await github("trial-reminders", {
        [BACKUP_CLAIM_HEADER]: id,
      });
      expect(late.body.reason).toBe(BACKUP_REFUSAL_REASON);
      expect(await runsSince("trial-reminders", 0)).toBe(1);
    });

    it("a claim header counts only for the job whose claim it names", async () => {
      const id = backupClaimId("storage-mirror", at(0));
      await prisma.cronJobRun.create({
        data: {
          id,
          jobName: backupJobName("storage-mirror"),
          status: "running",
          startedAt: at(0),
        },
      });

      await github("sync-xero-payments", { [BACKUP_CLAIM_HEADER]: id });
      await github("storage-mirror", { [BACKUP_CLAIM_HEADER]: id });

      const sighted = await prisma.cronJobRun.findMany({
        where: { jobName: { in: ALL_PATHS.map(externalCallId) } },
        select: { jobName: true },
        take: 20,
      });
      expect(sighted).toEqual([
        { jobName: externalCallId("sync-xero-payments") },
      ]);
    });

    it("a backup call that arrives without its claim is failed and does not quiet the alarm", async () => {
      await stoppedScheduler();
      const app = appFetch();
      const losingClaim = ((input: URL, init: RequestInit) => {
        const headers = { ...(init.headers as Record<string, string>) };
        delete headers[BACKUP_CLAIM_HEADER];
        return app.send(input, { ...init, headers });
      }) as unknown as typeof fetch;

      await runSchedulerBackup(losingClaim);

      // Nothing ran, and no claim says it did.
      expect(await runsSince("sync-xero-payments", 0)).toBe(0);
      const rows = await claims();
      expect(rows).toHaveLength(ALL_PATHS.length);
      expect(rows.filter((row) => row.status !== "failed")).toEqual([]);
      // Calls that ran nothing are not the scheduler running.
      await expect(lastTickRun()).resolves.toEqual(at(-180));
      await expect(checkProductionScheduler(new Date())).resolves.toBe(
        "alerted",
      );
      expect((await github("sync-xero-payments")).body.status).toBe(
        "completed",
      );
    });

    it("a backup call arriving after its quarter hour ended runs nothing", async () => {
      await stoppedScheduler();
      clock(14.999);
      const app = appFetch();
      const slowToArrive = ((input: URL, init: RequestInit) => {
        if (String(input).endsWith("/sync-xero-payments")) clock(15.001);
        return app.send(input, init);
      }) as unknown as typeof fetch;

      await runSchedulerBackup(slowToArrive);

      // The claim was for the quarter that ended: it ran no job in the next.
      expect(await runsSince("sync-xero-payments", 0)).toBe(0);
      expect(
        await prisma.cronJobRun.findUnique({
          where: { id: backupClaimId("sync-xero-payments", at(0)) },
          select: { status: true },
        }),
      ).toEqual({ status: "failed" });

      clock(20);
      await runSchedulerBackup(app.send);
      expect((await github("sync-xero-payments")).body.status).toBe("skipped");
      expect(await runsSince("sync-xero-payments", 0)).toBe(1);
    });

    it("a claim lets one call through", async () => {
      const id = backupClaimId("sync-xero-payments", at(0));
      await prisma.cronJobRun.create({
        data: {
          id,
          jobName: backupJobName("sync-xero-payments"),
          status: "running",
          startedAt: at(0),
        },
      });
      const claimed = { [BACKUP_CLAIM_HEADER]: id };

      const first = await github("sync-xero-payments", claimed);
      const second = await github("sync-xero-payments", claimed);

      expect(first.body.status).toBe("completed");
      expect(second.body.reason).toBe(BACKUP_REFUSAL_REASON);
      expect(await runsSince("sync-xero-payments", 0)).toBe(1);
    });

    it("a success answer that never reached the gate is not a run", async () => {
      await stoppedScheduler();
      const app = appFetch({
        "sync-xero-payments": () =>
          new Response("<html>a page from something in between</html>", {
            status: 200,
          }),
      });

      await runSchedulerBackup(app.send);

      expect((await claims()).filter((row) => row.status === "failed")).toEqual(
        [
          {
            jobName: backupJobName("sync-xero-payments"),
            status: "failed",
            errorMessage: "claim not accepted",
          },
        ],
      );
      expect((await github("sync-xero-payments")).body.status).toBe(
        "completed",
      );
    });

    it("two recovery sweeps at once notify once", async () => {
      const stamp = `ra8843-${process.pid}-${performance.now()}`;
      const owner = await prisma.user.create({
        data: { email: `${stamp}@example.com` },
        select: { id: true },
      });
      const org = await prisma.organization.create({
        data: { name: stamp, ownerId: owner.id },
        select: { id: true },
      });
      const job = await prisma.storageMirrorJob.create({
        data: {
          orgId: org.id,
          kind: "PHOTO",
          status: "FAILED",
          attempts: 5,
          sourceStoragePath: "test/fake.jpg",
          filename: "fake.jpg",
          mimeType: "image/jpeg",
        },
        select: { id: true },
      });
      const held = holdReads((text) => text.includes('"StorageMirrorJob"'));

      try {
        await Promise.all([sweepDeadLetters(), sweepDeadLetters()]);
      } finally {
        held.restore();
      }

      try {
        expect(held.reads).toBe(2);
        expect(
          await prisma.notification.count({ where: { userId: owner.id } }),
        ).toBe(1);
        expect(
          await prisma.storageMirrorJob.findUnique({
            where: { id: job.id },
            select: { status: true },
          }),
        ).toEqual({ status: "DEAD_LETTER" });
      } finally {
        await prisma.user.delete({ where: { id: owner.id } });
      }
    });
  },
);
