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

