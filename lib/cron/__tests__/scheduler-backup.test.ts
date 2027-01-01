/**
 * RA-8843 / D-032 / D-033 — where the app's scheduler runs, how often it
 * claims, and that the slot gate never stops a job when the database cannot
 * answer. The
 * claim rules themselves are proved on real Postgres in
 * scheduler-backup.integration.test.ts.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";

const mocks = vi.hoisted(() => ({
  findFirst: vi.fn(),
  findUnique: vi.fn(),
  upsert: vi.fn(),
  updateMany: vi.fn(),
  transaction: vi.fn(),
}));

vi.mock("@/lib/prisma", () => ({
  prisma: {
    cronJobRun: {
      findFirst: mocks.findFirst,
      findUnique: mocks.findUnique,
      upsert: mocks.upsert,
      updateMany: mocks.updateMany,
    },
    $transaction: mocks.transaction,
  },
}));

import {
  BACKUP_CLAIM_HEADER,
  backupClaimId,
  backupDueCrons,
  gateScheduledCall,
  slotStart,
} from "../cron-slots";
import { startSchedulerBackup } from "../scheduler-backup";

const NOW = new Date("2026-12-03T08:07:00.000Z");
const SECRET = "fake-cron-secret-for-tests";

function liveHost() {
  vi.stubEnv("NODE_ENV", "production");
  vi.stubEnv("VERCEL", "");
  vi.stubEnv("NEXT_PUBLIC_APP_URL", "https://restoreassist.app");
  vi.stubEnv("NEXTAUTH_URL", "https://restoreassist.app");
  vi.stubEnv("CRON_SECRET", SECRET);
}

beforeEach(() => {
  vi.spyOn(console, "error").mockImplementation(() => {});
  vi.spyOn(console, "log").mockImplementation(() => {});
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  vi.useRealTimers();
  for (const m of Object.values(mocks)) m.mockReset();
});

describe("slotStart", () => {
  it.each([
    ["every15", "2026-12-03T08:00:00.000Z"],
    ["hourly", "2026-12-03T08:00:00.000Z"],
    ["daily@08", "2026-12-03T08:00:00.000Z"],
    ["daily@09", "2026-12-02T09:00:00.000Z"],
  ] as const)("%s", (cadence, expected) => {
    expect(slotStart(cadence, NOW).toISOString()).toBe(expected);
  });
});

describe("backupDueCrons away from a quarter-hour boundary", () => {
  // The timer fires at boot plus five minutes, so almost never on a boundary.
  const due = (time: string) =>
    backupDueCrons(new Date(`2026-12-03T${time}:00.000Z`)).map((c) => c.path);

  it("takes every daily job first, then the quarter's tick jobs", () => {
    expect(due("08:22")).toEqual([
      "cron-watchdog",
      "trial-reminders",
      "founding-trial",
      "winback",
      "pricing-setup-reminders",
      "readings-due",
      "sync-xero-payments",
      "storage-mirror",
      "storage-mirror-recovery",
    ]);
  });

  // D-033: the app is the primary caller, so a daily job is offered from its
  // own hour; the claim then runs it once in that slot.
  it("offers a daily job from its own hour, not two hours later", () => {
    expect(due("19:02")).toContain("pricing-setup-reminders");
    expect(due("02:05")).toContain("readings-due");
    expect(due("20:01")).toContain("cron-watchdog");
    expect(due("22:03")).toContain("trial-reminders");
    expect(due("23:04")).toContain("winback");
  });
});

describe("the slot gate when the database cannot answer", () => {
  const request = (headers: Record<string, string> = {}) =>
    new NextRequest("http://localhost/api/cron/storage-mirror", { headers });

  it("runs an outside call and logs it", async () => {
    mocks.transaction.mockRejectedValue(new Error("db down"));

    await expect(
      gateScheduledCall(request(), "storage-mirror"),
    ).resolves.toBeNull();

    expect(console.error).toHaveBeenCalledWith(
      expect.stringContaining("running the job"),
      expect.anything(),
    );
  });

  it("refuses a backup call whose claim it cannot confirm, and records no outside call", async () => {
    vi.useFakeTimers({ now: NOW });
    mocks.updateMany.mockRejectedValue(new Error("db down"));
    const claimId = backupClaimId("storage-mirror", slotStart("every15", NOW));

    const response = await gateScheduledCall(
      request({ [BACKUP_CLAIM_HEADER]: claimId }),
      "storage-mirror",
    );

    expect(await response?.json()).toMatchObject({ status: "skipped" });
    expect(mocks.updateMany).toHaveBeenCalledTimes(1);
    expect(mocks.transaction).not.toHaveBeenCalled();
  });
});

describe("where the backup runs", () => {
  it.each([
    ["a development server", { NODE_ENV: "development" }],
    ["the Vercel sandbox", { VERCEL: "1" }],
    ["a host with no CRON_SECRET", { CRON_SECRET: "" }],
  ])("starts nothing on %s", async (_label, env) => {
    vi.useFakeTimers({ now: NOW });
    liveHost();
    for (const [k, v] of Object.entries(env)) vi.stubEnv(k, v);

    const stop = startSchedulerBackup();
    await vi.advanceTimersByTimeAsync(60 * 60_000);

    expect(mocks.findFirst).not.toHaveBeenCalled();
    expect(mocks.transaction).not.toHaveBeenCalled();
    expect(console.log).toHaveBeenCalledWith(
      expect.stringContaining("[scheduler-backup] off:"),
    );
    stop();
  });

  it("claims every due job a minute after boot and every five after, with no silence check first", async () => {
    vi.useFakeTimers({ now: NOW });
    liveHost();
    mocks.transaction.mockRejectedValue(new Error("db down"));

    const stop = startSchedulerBackup();
    startSchedulerBackup();
    await vi.advanceTimersByTimeAsync(60_000 - 1);
    expect(mocks.transaction).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    // 08:08: one claim per job due then, each its own transaction, plus the
    // first claim cleanup, and no read of when GitHub last called before them.
    const firstPass = backupDueCrons(new Date()).length + 1;
    expect(mocks.transaction).toHaveBeenCalledTimes(firstPass);
    expect(mocks.findFirst).not.toHaveBeenCalled();
    // One failed claim does not stop the others.
    expect(console.error).toHaveBeenCalledWith(
      expect.stringContaining("did not run"),
      expect.anything(),
    );
    await vi.advanceTimersByTimeAsync(5 * 60_000);
    const secondPass = backupDueCrons(new Date()).length;
    expect(mocks.transaction).toHaveBeenCalledTimes(firstPass + secondPass);

    stop();
    await vi.advanceTimersByTimeAsync(60 * 60_000);
    expect(mocks.transaction).toHaveBeenCalledTimes(firstPass + secondPass);
  });

  it("never runs two passes at once in one process", async () => {
    vi.useFakeTimers({ now: NOW });
    liveHost();
    mocks.transaction.mockReturnValue(new Promise(() => {}));

    const stop = startSchedulerBackup();
    await vi.advanceTimersByTimeAsync(30 * 60_000);

    // The first claim and the first cleanup, each stuck; nothing after them.
    expect(mocks.transaction).toHaveBeenCalledTimes(2);
    stop();
  });

  it("keeps running passes while a claim cleanup is stuck on a lock", async () => {
    vi.useFakeTimers({ now: NOW });
    liveHost();
    const used = vi.fn().mockResolvedValue({ id: "a run in the slot" });
    const tx = {
      // The cleanup's first statement never returns, as behind a row lock.
      $executeRaw: (sql: TemplateStringsArray) =>
        sql.join("").includes("lock_timeout")
          ? new Promise(() => {})
          : Promise.resolve(0),
      cronJobRun: { findFirst: used },
    };
    mocks.transaction.mockImplementation(
      (fn: (client: typeof tx) => Promise<unknown>) => fn(tx),
    );

    const stop = startSchedulerBackup();
    await vi.advanceTimersByTimeAsync(60_000);
    const firstPass = used.mock.calls.length;
    expect(firstPass).toBeGreaterThan(0);
    await vi.advanceTimersByTimeAsync(3 * 5 * 60_000);

    // Three more passes made their claim checks; one cleanup, still waiting.
    expect(used.mock.calls.length).toBeGreaterThan(firstPass * 3);
    expect(mocks.transaction).toHaveBeenCalledTimes(
      used.mock.calls.length + 1,
    );
    stop();
  });
});

describe("instrumentation register()", () => {
  it("starts the backup even when the watch cannot start", async () => {
    vi.resetModules();
    const startBackup = vi.fn(() => () => {});
    vi.doMock("../scheduler-deadman", () => ({
      startSchedulerWatch: () => {
        throw new Error("watch broke");
      },
    }));
    vi.doMock("../scheduler-backup", () => ({
      startSchedulerBackup: startBackup,
    }));
    vi.doMock("@/lib/observability", () => ({
      reportError: vi.fn(),
      installProcessErrorHandlers: vi.fn(),
      redactRoutePath: (path: string) => path,
    }));
    vi.doMock("@/lib/ops/health-watch", () => ({
      startHealthWatch: () => () => {},
    }));
    const { register } = await import("../../../instrumentation");

    vi.stubEnv("NEXT_RUNTIME", "nodejs");
    await register();

    expect(startBackup).toHaveBeenCalledTimes(1);
    vi.doUnmock("../scheduler-deadman");
    vi.doUnmock("../scheduler-backup");
    vi.doUnmock("@/lib/observability");
    vi.doUnmock("@/lib/ops/health-watch");
  });
});
