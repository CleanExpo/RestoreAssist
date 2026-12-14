/**
 * RA-8843 — the live app notices that nothing is calling its cron routes.
 *
 * The database is a small in-memory stand-in here; the two-instance claim is
 * proved against real Postgres in scheduler-deadman.integration.test.ts.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  findFirst: vi.fn(),
  create: vi.fn(),
  update: vi.fn(),
  executeRaw: vi.fn(),
  sendEmail: vi.fn(),
}));

vi.mock("@/lib/prisma", () => {
  const cronJobRun = {
    findFirst: mocks.findFirst,
    create: mocks.create,
    update: mocks.update,
  };
  return {
    prisma: {
      cronJobRun,
      $transaction: (work: (tx: unknown) => unknown) =>
        work({ cronJobRun, $executeRaw: mocks.executeRaw }),
    },
  };
});
vi.mock("@/lib/email-send", () => ({ sendEmail: mocks.sendEmail }));

import { PRODUCTION_ENABLED } from "../production-schedule";
import {
  SCHEDULER_ALERT_JOB,
  SCHEDULER_HEARTBEAT_JOBS,
  SCHEDULER_SILENT_AFTER_MINUTES,
  checkProductionScheduler,
  schedulerWatchDisabledReason,
  startSchedulerWatch,
} from "../scheduler-deadman";

const NOW = new Date("2026-12-02T08:00:00.000Z");
const minutesAgo = (m: number) => new Date(NOW.getTime() - m * 60_000);

/** Route the two reads: the heartbeat read and the "already alerted?" read. */
function database({
  lastRunAt,
  alerted = false,
}: {
  lastRunAt: Date | null;
  alerted?: boolean;
}) {
  mocks.findFirst.mockImplementation(
    async (args: { where: { jobName: unknown } }) => {
      if (args.where.jobName === SCHEDULER_ALERT_JOB) {
        return alerted ? { id: "earlier-alert" } : null;
      }
      return lastRunAt ? { startedAt: lastRunAt } : null;
    },
  );
}

beforeEach(() => {
  vi.stubEnv("CRON_ALERT_EMAIL", "ops@example.com");
  mocks.create.mockResolvedValue({ id: "alert-1" });
  mocks.update.mockResolvedValue({});
  mocks.sendEmail.mockResolvedValue("message-1");
  vi.spyOn(console, "error").mockImplementation(() => {});
  vi.spyOn(console, "log").mockImplementation(() => {});
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  vi.useRealTimers();
  for (const m of Object.values(mocks)) m.mockReset();
});

describe("heartbeat", () => {
  it("reads only jobs the quarter-hour tick runs through runCronJob", () => {
    expect(SCHEDULER_HEARTBEAT_JOBS.length).toBeGreaterThan(0);
    expect(SCHEDULER_HEARTBEAT_JOBS).toContain("sync-xero-payments");
    for (const jobName of SCHEDULER_HEARTBEAT_JOBS) {
      const cron = PRODUCTION_ENABLED.find((c) => c.path === jobName);
      expect(cron?.cadence).toMatch(/^(every15|every30|hourly)$/);
    }
  });
});

describe("checkProductionScheduler", () => {
  // D-033: the app's own scheduler is the primary caller, so its runs count;
  // GitHub being quiet is not an outage.
  it("reads the newest tick job run from any caller, not GitHub's calls", async () => {
    database({ lastRunAt: minutesAgo(5) });

    await expect(checkProductionScheduler(NOW)).resolves.toBe("alive");

    expect(mocks.findFirst).toHaveBeenCalledTimes(1);
    const read = mocks.findFirst.mock.calls[0][0];
    // The newest start, from any caller, ignoring starts dated ahead of now.
    expect(read.orderBy).toEqual({ startedAt: "desc" });
    expect(read.where).toEqual({
      jobName: { in: [...SCHEDULER_HEARTBEAT_JOBS] },
      startedAt: { lte: new Date(NOW.getTime() + 5 * 60_000) },
    });
  });

  it("sends nothing while runs are still arriving", async () => {
    database({ lastRunAt: minutesAgo(SCHEDULER_SILENT_AFTER_MINUTES) });

    await expect(checkProductionScheduler(NOW)).resolves.toBe("alive");

    expect(mocks.sendEmail).not.toHaveBeenCalled();
    expect(mocks.create).not.toHaveBeenCalled();
  });

  it("emails the operator once the scheduler has been silent too long", async () => {
    database({ lastRunAt: minutesAgo(SCHEDULER_SILENT_AFTER_MINUTES + 1) });

    await expect(checkProductionScheduler(NOW)).resolves.toBe("alerted");

    expect(mocks.sendEmail).toHaveBeenCalledTimes(1);
    const email = mocks.sendEmail.mock.calls[0][0];
    expect(email.to).toBe("ops@example.com");
    expect(email.subject).toContain("scheduler has stopped");
    expect(email.html).toContain(
      minutesAgo(SCHEDULER_SILENT_AFTER_MINUTES + 1).toISOString(),
    );
    expect(mocks.update).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: "alert-1" },
        data: expect.objectContaining({ status: "completed" }),
      }),
    );
  });

  it("treats no run on record as stopped", async () => {
    database({ lastRunAt: null });

    await expect(checkProductionScheduler(NOW)).resolves.toBe("alerted");
    expect(mocks.sendEmail.mock.calls[0][0].html).toContain(
      "no start of sync-xero-payments",
    );
  });

  it("stays quiet when this outage was already reported", async () => {
    database({ lastRunAt: minutesAgo(600), alerted: true });

    await expect(checkProductionScheduler(NOW)).resolves.toBe(
      "already-alerted",
    );

    expect(mocks.sendEmail).not.toHaveBeenCalled();
    expect(mocks.create).not.toHaveBeenCalled();
  });

  it("claims under a lock before it sends", async () => {
    database({ lastRunAt: minutesAgo(600) });

    await checkProductionScheduler(NOW);

    expect(mocks.executeRaw.mock.invocationCallOrder[0]).toBeLessThan(
      mocks.create.mock.invocationCallOrder[0],
    );
    expect(mocks.create.mock.invocationCallOrder[0]).toBeLessThan(
      mocks.sendEmail.mock.invocationCallOrder[0],
    );
  });

  it("marks the claim failed when the email does not go, so the next check retries", async () => {
    database({ lastRunAt: minutesAgo(600) });
    mocks.sendEmail.mockResolvedValue(null);

    await expect(checkProductionScheduler(NOW)).resolves.toBe("send-failed");

    expect(mocks.update).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ status: "failed" }),
      }),
    );
  });

  it("marks the claim failed when the sender throws", async () => {
    database({ lastRunAt: minutesAgo(600) });
    mocks.sendEmail.mockRejectedValue(new Error("provider down"));

    await expect(checkProductionScheduler(NOW)).resolves.toBe("send-failed");

    expect(mocks.update).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ status: "failed" }),
      }),
    );
  });

  it("says loudly that nobody can be told when no recipient is set", async () => {
    vi.stubEnv("CRON_ALERT_EMAIL", " ");
    database({ lastRunAt: minutesAgo(600) });

    await expect(checkProductionScheduler(NOW)).resolves.toBe("no-recipient");

    expect(mocks.sendEmail).not.toHaveBeenCalled();
    expect(mocks.create).not.toHaveBeenCalled();
    expect(console.error).toHaveBeenCalledWith(
      expect.stringContaining("CRON_ALERT_EMAIL unset"),
    );
  });

  it("does not read a failed database query as a healthy scheduler", async () => {
    mocks.findFirst.mockRejectedValue(new Error("db down"));

    await expect(checkProductionScheduler(NOW)).rejects.toThrow("db down");
    expect(mocks.sendEmail).not.toHaveBeenCalled();
  });
});

describe("where the watch runs", () => {
  function liveHost() {
    vi.stubEnv("NODE_ENV", "production");
    vi.stubEnv("VERCEL", "");
    vi.stubEnv("NEXT_PUBLIC_APP_URL", "https://restoreassist.app");
    vi.stubEnv("NEXTAUTH_URL", "https://restoreassist.app");
  }

  it("runs on the live host", () => {
    liveHost();
    expect(schedulerWatchDisabledReason()).toBeNull();
  });

  it.each(["NEXT_PUBLIC_APP_URL", "NEXTAUTH_URL"])(
    "runs when %s alone names the live host",
    (name) => {
      liveHost();
      vi.stubEnv("NEXT_PUBLIC_APP_URL", "");
      vi.stubEnv("NEXTAUTH_URL", "");
      vi.stubEnv(name, "https://restoreassist.app");
      expect(schedulerWatchDisabledReason()).toBeNull();
    },
  );

  it.each([
    ["a development server", { NODE_ENV: "development" }],
    ["the Vercel sandbox", { VERCEL: "1" }],
    [
      "a production build on another address",
      {
        NEXT_PUBLIC_APP_URL: "http://localhost:3000",
        NEXTAUTH_URL: "not a url",
      },
    ],
  ])("stays off on %s and says why", (_label, env) => {
    liveHost();
    for (const [k, v] of Object.entries(env)) vi.stubEnv(k, v);
    expect(schedulerWatchDisabledReason()).toEqual(expect.any(String));
  });

  it("checks soon after boot, then every quarter hour, and survives a failed check", async () => {
    vi.useFakeTimers({ now: NOW });
    liveHost();
    mocks.findFirst.mockRejectedValue(new Error("db down"));

    const stop = startSchedulerWatch();
    const again = startSchedulerWatch();
    await vi.advanceTimersByTimeAsync(5 * 60_000);
    expect(mocks.findFirst).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(15 * 60_000);
    expect(mocks.findFirst).toHaveBeenCalledTimes(2);
    expect(console.error).toHaveBeenCalledWith(
      expect.stringContaining("check did not run"),
      expect.anything(),
    );

    stop();
    again();
    await vi.advanceTimersByTimeAsync(60 * 60_000);
    expect(mocks.findFirst).toHaveBeenCalledTimes(2);
  });

  it("starts nothing away from the live host", async () => {
    vi.useFakeTimers({ now: NOW });
    vi.stubEnv("NODE_ENV", "test");
    const stop = startSchedulerWatch();
    await vi.advanceTimersByTimeAsync(60 * 60_000);
    expect(mocks.findFirst).not.toHaveBeenCalled();
    stop();
  });
});

describe("instrumentation register()", () => {
  it("starts the watch in the Node runtime only", async () => {
    vi.resetModules();
    const start = vi.fn(() => () => {});
    vi.doMock("../scheduler-deadman", () => ({ startSchedulerWatch: start }));
    const { register } = await import("../../../instrumentation");

    vi.stubEnv("NEXT_RUNTIME", "edge");
    await register();
    expect(start).not.toHaveBeenCalled();

    vi.stubEnv("NEXT_RUNTIME", "nodejs");
    await register();
    expect(start).toHaveBeenCalledTimes(1);

    vi.doUnmock("../scheduler-deadman");
  });
});
