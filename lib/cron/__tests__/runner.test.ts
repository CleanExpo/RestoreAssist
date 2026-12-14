import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const cronJobRunFindFirst = vi.fn();
const cronJobRunCreate = vi.fn();
const cronJobRunUpdate = vi.fn();
const lockExecuteRaw = vi.fn();
const transaction = vi.fn();

// RA-7774: the claim (check + create) runs inside prisma.$transaction on the
// transaction client `tx`; the finish/fail update after the handler uses prisma.
const tx = {
  $executeRaw: (...args: unknown[]) => lockExecuteRaw(...args),
  cronJobRun: {
    findFirst: (...args: unknown[]) => cronJobRunFindFirst(...args),
    create: (...args: unknown[]) => cronJobRunCreate(...args),
  },
};

vi.mock("@/lib/prisma", () => ({
  prisma: {
    $transaction: (...args: unknown[]) => transaction(...args),
    cronJobRun: {
      update: (...args: unknown[]) => cronJobRunUpdate(...args),
    },
  },
}));

import { PG_POOL_CONNECTION_TIMEOUT_MS } from "@/lib/prisma-pool-config";
import { ALREADY_RAN_THIS_SLOT, runCronJob } from "../runner";
import { dailyCatchUpCrons } from "../production-schedule";

beforeEach(() => {
  cronJobRunFindFirst.mockReset();
  cronJobRunCreate.mockReset();
  cronJobRunUpdate.mockReset();
  lockExecuteRaw.mockReset();
  transaction.mockReset();

  transaction.mockImplementation((claim: (t: typeof tx) => unknown) =>
    claim(tx),
  );
  lockExecuteRaw.mockResolvedValue(0);
  cronJobRunFindFirst.mockResolvedValue(null);
  cronJobRunCreate.mockResolvedValue({ id: "run_1" });
  cronJobRunUpdate.mockResolvedValue({});
});

describe("runCronJob", () => {
  it("claims the run inside one transaction, taking the per-job advisory lock before the check", async () => {
    const order: string[] = [];
    transaction.mockImplementation(
      async (claim: (t: typeof tx) => unknown) => {
        const claimed = await claim(tx);
        order.push("commit");
        return claimed;
      },
    );
    lockExecuteRaw.mockImplementation(async () => {
      order.push("lock");
      return 0;
    });
    cronJobRunFindFirst.mockImplementation(async () => {
      order.push("check");
      return null;
    });
    cronJobRunCreate.mockImplementation(async () => {
      order.push("create");
      return { id: "run_1" };
    });
    const handler = vi.fn(async () => {
      order.push("handler");
      return { itemsProcessed: 0 };
    });

    await runCronJob("test-job", handler);

    expect(transaction).toHaveBeenCalledTimes(1);
    // The handler runs after the claim transaction has returned, not inside it.
    expect(order).toEqual(["lock", "check", "create", "commit", "handler"]);
    const [sqlParts, ...values] = lockExecuteRaw.mock.calls[0] as [
      TemplateStringsArray,
      ...unknown[],
    ];
    expect(sqlParts.join("?")).toContain("pg_advisory_xact_lock(hashtext(");
    // The job name is a bound parameter, never spliced into the SQL text.
    expect(values).toEqual(["test-job"]);
    expect(sqlParts.join("?")).not.toContain("test-job");
  });

  it("opens the claim transaction with a connection wait no tighter than the pool's", async () => {
    await runCronJob("test-job", vi.fn().mockResolvedValue({ itemsProcessed: 0 }));

    // Prisma's interactive defaults are maxWait 2s / timeout 5s; the pool in
    // lib/prisma.ts waits 20s for a connection.
    expect(transaction).toHaveBeenCalledWith(expect.any(Function), {
      maxWait: 20_000,
      timeout: 20_000,
    });
    expect(transaction.mock.calls[0][1].maxWait).toBe(
      PG_POOL_CONNECTION_TIMEOUT_MS,
    );
  });

  it("propagates a rejected claim transaction unchanged: no handler, no run recorded, not skipped", async () => {
    const claimError = new Error("Transaction API error: Unable to start a transaction");
    transaction.mockRejectedValueOnce(claimError);
    const handler = vi.fn();

    await expect(runCronJob("test-job", handler)).rejects.toBe(claimError);

    expect(handler).not.toHaveBeenCalled();
    expect(cronJobRunUpdate).not.toHaveBeenCalled();
  });

  it("propagates a check that throws inside the claim unchanged, as main's bare findFirst did", async () => {
    const checkError = new Error("connection reset");
    cronJobRunFindFirst.mockRejectedValueOnce(checkError);
    const handler = vi.fn();

    await expect(runCronJob("test-job", handler)).rejects.toBe(checkError);

    expect(cronJobRunCreate).not.toHaveBeenCalled();
    expect(handler).not.toHaveBeenCalled();
    expect(cronJobRunUpdate).not.toHaveBeenCalled();
  });

  it("skips when a recent run is already in progress (overlap protection)", async () => {
    cronJobRunFindFirst.mockResolvedValueOnce({ id: "running_1" });
    const handler = vi.fn();

    const result = await runCronJob("test-job", handler);

    expect(result.status).toBe("skipped");
    expect(handler).not.toHaveBeenCalled();
    expect(cronJobRunCreate).not.toHaveBeenCalled();
  });

  it("returns status completed and records the run on success", async () => {
    const handler = vi.fn().mockResolvedValue({
      itemsProcessed: 3,
      metadata: { foo: "bar" },
    });

    const result = await runCronJob("test-job", handler);

    expect(result.status).toBe("completed");
    expect(result.itemsProcessed).toBe(3);
    expect(cronJobRunUpdate).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: "run_1" },
        data: expect.objectContaining({ status: "completed" }),
      }),
    );
  });

  it("throws a sanitised error on failure — never a non-2xx-invisible resolved 'failed' result", async () => {
    const handler = vi
      .fn()
      .mockRejectedValue(new Error("supersecret connection string leaked"));

    await expect(runCronJob("test-job", handler)).rejects.toThrow();

    let thrown: unknown;
    try {
      await runCronJob("test-job", handler);
    } catch (err) {
      thrown = err;
    }

    expect(thrown).toBeInstanceOf(Error);
    // RA-6968: the raw error message must never surface on the thrown error
    // that propagates into the HTTP response — only the internal DB record
    // (asserted below) retains it.
    expect((thrown as Error).message).not.toContain("supersecret");
  });

  it("reports a failed job as one structured [error] line naming the job", async () => {
    const spy = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const handler = vi.fn().mockRejectedValue(new Error("boom: db timeout"));
      await expect(runCronJob("test-job", handler)).rejects.toThrow();
      const line = spy.mock.calls.find((c) => c[0] === "[error]");
      expect(line).toBeDefined();
      const payload = JSON.parse(String(line![1]));
      expect(payload).toMatchObject({
        stage: "cron-job",
        job: "test-job",
        message: "boom: db timeout",
      });
    } finally {
      spy.mockRestore();
    }
  });

  it("still records the real error message internally (DB audit trail) even though it throws", async () => {
    const handler = vi.fn().mockRejectedValue(new Error("boom: db timeout"));

    await expect(runCronJob("test-job", handler)).rejects.toThrow();

    expect(cronJobRunUpdate).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: "run_1" },
        data: expect.objectContaining({
          status: "failed",
          errorMessage: "boom: db timeout",
        }),
      }),
    );
  });
});

describe("runCronJob — the error report cannot stop the failure being recorded", () => {
  it("marks the run failed even when the thrown error has a non-string stack", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const odd = new Error("boom: odd stack");
    Object.defineProperty(odd, "stack", { value: { frames: [] } });
    const handler = vi.fn().mockRejectedValue(odd);

    await expect(runCronJob("test-job", handler)).rejects.toThrow(
      'Cron job "test-job" failed',
    );

    expect(cronJobRunUpdate).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: "run_1" },
        data: expect.objectContaining({ status: "failed" }),
      }),
    );
  });
});

describe("runCronJob — RA-8215 once per daily slot", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("skips a daily production job that already ran or is running in this slot", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-12-11T10:07:00Z"));
    // First read: the overlap check (nothing running). Second: the slot check.
    cronJobRunFindFirst.mockResolvedValueOnce(null).mockResolvedValueOnce({ id: "earlier" });
    const handler = vi.fn();

    const result = await runCronJob("winback", handler);

    expect(result.status).toBe("skipped");
    expect(result.metadata).toEqual({
      reason: ALREADY_RAN_THIS_SLOT,
      // winback is daily@23: at 10:07 the slot is yesterday's 23:00.
      slot: "2026-12-10T23:00:00.000Z",
    });
    expect(handler).not.toHaveBeenCalled();
    expect(cronJobRunCreate).not.toHaveBeenCalled();
    expect(cronJobRunFindFirst).toHaveBeenLastCalledWith({
      where: {
        jobName: "winback",
        // A failed run does not count, so a retry may run.
        status: { in: ["running", "completed"] },
        startedAt: { gte: new Date("2026-12-10T23:00:00Z") },
      },
      select: { id: true },
    });
  });

  it("runs a daily production job whose slot has no run yet", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-12-11T22:11:00Z"));
    const handler = vi.fn().mockResolvedValue({ itemsProcessed: 2 });

    const result = await runCronJob("trial-reminders", handler);

    expect(result.status).toBe("completed");
    expect(handler).toHaveBeenCalledTimes(1);
    expect(cronJobRunFindFirst).toHaveBeenCalledTimes(2);
    expect(cronJobRunFindFirst.mock.calls[1][0].where.startedAt).toEqual({
      gte: new Date("2026-12-11T22:00:00Z"),
    });
  });

  it("checks the slot for each of the four daily jobs, and for no tick job", async () => {
    for (const jobName of [
      "pricing-setup-reminders",
      "cron-watchdog",
      "trial-reminders",
      "winback",
    ]) {
      cronJobRunFindFirst.mockReset().mockResolvedValueOnce(null).mockResolvedValueOnce({ id: "x" });
      const handler = vi.fn();
      expect((await runCronJob(jobName, handler)).status, jobName).toBe("skipped");
      expect(handler, jobName).not.toHaveBeenCalled();
    }
    for (const jobName of ["sync-invoices", "storage-mirror", "test-job"]) {
      cronJobRunFindFirst.mockReset().mockResolvedValue(null);
      await runCronJob(jobName, vi.fn().mockResolvedValue({ itemsProcessed: 0 }));
      expect(cronJobRunFindFirst, jobName).toHaveBeenCalledTimes(1);
    }
  });
});

/**
 * Slot semantics (RA-8215 technical ruling, 11 Dec 2026): for a daily job,
 * "the same day" is the 24-hour slot that starts at its scheduled UTC hour,
 * NOT the UTC calendar day. These tests run the real guard against an
 * in-memory CronJobRun table, so each run sees the rows earlier runs wrote.
 */
describe("runCronJob — RA-8215 slot semantics: the 24-hour slot from the scheduled UTC hour, not the UTC calendar day", () => {
  type Row = { id: string; jobName: string; status: string; startedAt: Date };
  let rows: Row[];

  beforeEach(() => {
    rows = [];
    vi.useFakeTimers({ toFake: ["Date"] });
    cronJobRunFindFirst.mockImplementation(
      async ({ where }: { where: { jobName: string; status: string | { in: string[] }; startedAt: { gte: Date } } }) =>
        rows.find(
          (r) =>
            r.jobName === where.jobName &&
            (typeof where.status === "string"
              ? r.status === where.status
              : where.status.in.includes(r.status)) &&
            r.startedAt >= where.startedAt.gte,
        ) ?? null,
    );
    cronJobRunCreate.mockImplementation(async ({ data }: { data: { jobName: string; status: string } }) => {
      const row = { id: `run_${rows.length + 1}`, ...data, startedAt: new Date() };
      rows.push(row);
      return row;
    });
    cronJobRunUpdate.mockImplementation(async ({ where, data }: { where: { id: string }; data: Partial<Row> }) => {
      const row = rows.find((r) => r.id === where.id)!;
      Object.assign(row, data);
      return row;
    });
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  /** One call at `iso` (a schedule line, a catch-up tick or a manual dispatch). */
  async function callAt(iso: string, jobName = "winback") {
    vi.setSystemTime(new Date(iso));
    const handler = vi.fn().mockResolvedValue({ itemsProcessed: 1 });
    const result = await runCronJob(jobName, handler);
    return { status: result.status, ran: handler.mock.calls.length === 1 };
  }

  it("catches up a winback whose 23:00 UTC line was dropped once after 00:00 UTC, as the run for the slot that began the evening before", async () => {
    // winback is daily@23. Its 23:11 UTC line on 11 Dec was dropped, so the
    // slot that began 2026-12-11 23:00 UTC has no run.
    // The first tick after midnight UTC selects it for catch-up...
    expect(dailyCatchUpCrons(new Date("2026-12-12T00:07:00Z")).map((c) => c.path)).toContain(
      "winback",
    );
    // ...and the guard runs it, although it is now 12 Dec on the UTC calendar.
    expect(await callAt("2026-12-12T00:07:00Z")).toEqual({ status: "completed", ran: true });

    // Every later catch-up tick in that slot selects it again and is skipped.
    expect(dailyCatchUpCrons(new Date("2026-12-12T01:07:00Z")).map((c) => c.path)).toContain(
      "winback",
    );
    expect(await callAt("2026-12-12T01:07:00Z")).toEqual({ status: "skipped", ran: false });
    expect(await callAt("2026-12-12T22:07:00Z")).toEqual({ status: "skipped", ran: false });

    // 23:00 UTC on 12 Dec starts the next slot: the schedule line runs it once.
    expect(await callAt("2026-12-12T23:11:00Z")).toEqual({ status: "completed", ran: true });
    expect(await callAt("2026-12-13T00:07:00Z")).toEqual({ status: "skipped", ran: false });

    expect(rows.filter((r) => r.status === "completed")).toHaveLength(2);
  });

  it("counts a manual run before the job's hour for the previous slot, so the scheduled line then runs the new slot once (intended)", async () => {
    // A manual dispatch at 10:00 UTC on 11 Dec is in the winback slot that
    // began 2026-12-10 23:00 UTC. That slot had no run, so it runs.
    expect(await callAt("2026-12-11T10:00:00Z")).toEqual({ status: "completed", ran: true });
    // A second manual run in the same slot is skipped.
    expect(await callAt("2026-12-11T10:30:00Z")).toEqual({ status: "skipped", ran: false });

    // The 23:11 UTC schedule line the same UTC calendar day is in the NEW
    // slot (2026-12-11 23:00 UTC), so it runs, once. Two runs on one UTC
    // calendar day, one per slot: this is the ruled behaviour, not a defect.
    expect(await callAt("2026-12-11T23:11:00Z")).toEqual({ status: "completed", ran: true });
    expect(await callAt("2026-12-12T00:07:00Z")).toEqual({ status: "skipped", ran: false });

    expect(rows.filter((r) => r.status === "completed")).toHaveLength(2);
  });

  it("lets a failed run be retried in the same slot", async () => {
    vi.setSystemTime(new Date("2026-12-11T23:11:00Z"));
    await expect(
      runCronJob("winback", vi.fn().mockRejectedValue(new Error("provider down"))),
    ).rejects.toThrow('Cron job "winback" failed');
    expect(await callAt("2026-12-12T00:07:00Z")).toEqual({ status: "completed", ran: true });
  });
});

