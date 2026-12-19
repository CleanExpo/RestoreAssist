/**
 * RA-8843 — production runs two app instances, and both watch the scheduler.
 * Against real Postgres (CI Unit Tests provisions it): a stopped scheduler is
 * reported by exactly one of them, and a fresh run silences both.
 *
 * Only the email sender is replaced. The race is forced the way
 * runner-claim.integration.test.ts does it: each "already alerted?" read is
 * held until the other instance has read too, or HOLD_MS passes. A claim
 * without a lock then lets both read "nothing yet" and both send.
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

const sendEmail = vi.hoisted(() => vi.fn());
vi.mock("@/lib/email-send", () => ({ sendEmail }));

import { prisma } from "@/lib/prisma";
import {
  SCHEDULER_ALERT_JOB,
  SCHEDULER_HEARTBEAT_JOBS,
  checkProductionScheduler,
} from "../scheduler-deadman";

const HOLD_MS = 1_500;

type QueryFn = (...args: unknown[]) => unknown;

/** The read inside the claim: CronJobRun rows for earlier alerts. */
function isEarlierAlertRead(args: unknown[]): boolean {
  const query = args[0] as { text?: unknown; values?: unknown } | undefined;
  const values = query?.values ?? args[1];
  return (
    typeof query?.text === "string" &&
    /^\s*SELECT\b/i.test(query.text) &&
    query.text.includes('"CronJobRun"') &&
    Array.isArray(values) &&
    values.includes(SCHEDULER_ALERT_JOB)
  );
}

/** Hold each claim read until both instances have read, or HOLD_MS. */
function holdClaimReads() {
  const original = pg.Client.prototype.query as unknown as QueryFn;
  const waiters: Array<() => void> = [];
  const held = {
    reads: 0,
    restore: () => {
      (pg.Client.prototype as unknown as { query: QueryFn }).query = original;
    },
  };
  const bothRead = () =>
    new Promise<void>((resolve) => {
      if (held.reads >= 2) return resolve();
      waiters.push(resolve);
      setTimeout(resolve, HOLD_MS);
    });
  (pg.Client.prototype as unknown as { query: QueryFn }).query = function (
    this: unknown,
    ...args: unknown[]
  ) {
    if (!isEarlierAlertRead(args)) return original.apply(this, args);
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

describe.skipIf(!process.env.DATABASE_URL)(
  "scheduler dead-man's switch on real Postgres (RA-8843)",
  () => {
    // Far in the future, so rows other suites leave behind are always older
    // than this suite's heartbeat and can never look like a live scheduler.
    const BASE = Date.parse("2099-01-01T00:00:00.000Z");
    const at = (minutes: number) => new Date(BASE + minutes * 60_000);

    async function clear() {
      await prisma.cronJobRun.deleteMany({
        where: {
          OR: [
            { jobName: SCHEDULER_ALERT_JOB },
            // Outside-call and claim rows other suites leave behind. Since
            // D-033 the alarm reads tick job runs only; these are cleared so
            // the table holds nothing but what each test seeds.
            { jobName: { startsWith: "cron-external:" } },
            { jobName: { startsWith: "cron-backup:" } },
            { startedAt: { gte: at(-24 * 60) } },
          ],
        },
      });
    }

    async function schedulerRanAt(startedAt: Date) {
      await prisma.cronJobRun.create({
        data: {
          jobName: SCHEDULER_HEARTBEAT_JOBS[0],
          status: "failed",
          startedAt,
        },
      });
    }

    beforeEach(async () => {
      vi.stubEnv("CRON_ALERT_EMAIL", "ops@example.com");
      vi.spyOn(console, "error").mockImplementation(() => {});
      sendEmail.mockReset();
      sendEmail.mockImplementation(
        () =>
          new Promise((resolve) => setTimeout(() => resolve("message-1"), 50)),
      );
      await clear();
    });

    afterEach(() => {
      vi.unstubAllEnvs();
      vi.restoreAllMocks();
    });

    afterAll(async () => {
      await clear();
      await prisma.$disconnect();
    });

    it("sends exactly one alert when both instances check at once", async () => {
      await schedulerRanAt(at(0));
      const held = holdClaimReads();

      let results: string[];
      try {
        results = await Promise.all([
          checkProductionScheduler(at(180)),
          checkProductionScheduler(at(180)),
        ]);
      } finally {
        held.restore();
      }

      // Both claims read through the hook: the hold was live.
      expect(held.reads).toBe(2);
      expect(results.sort()).toEqual(["alerted", "already-alerted"]);
      expect(sendEmail).toHaveBeenCalledTimes(1);
    });

    it("repeats a reminder only after six hours, and again for a new outage", async () => {
      await schedulerRanAt(at(0));

      await expect(checkProductionScheduler(at(180))).resolves.toBe("alerted");
      await expect(checkProductionScheduler(at(195))).resolves.toBe(
        "already-alerted",
      );
      await expect(checkProductionScheduler(at(180 + 361))).resolves.toBe(
        "alerted",
      );

      await schedulerRanAt(at(600));
      await expect(checkProductionScheduler(at(615))).resolves.toBe("alive");
      await expect(checkProductionScheduler(at(600 + 121))).resolves.toBe(
        "alerted",
      );
      expect(sendEmail).toHaveBeenCalledTimes(3);
    });

    it("retries at the next check after a failed send", async () => {
      await schedulerRanAt(at(0));
      sendEmail.mockResolvedValueOnce(null);

      await expect(checkProductionScheduler(at(180))).resolves.toBe(
        "send-failed",
      );
      await expect(checkProductionScheduler(at(195))).resolves.toBe("alerted");
    });

    it("sends nothing while the scheduler is running", async () => {
      await schedulerRanAt(at(170));

      await expect(checkProductionScheduler(at(180))).resolves.toBe("alive");
      expect(sendEmail).not.toHaveBeenCalled();
    });
  },
);
