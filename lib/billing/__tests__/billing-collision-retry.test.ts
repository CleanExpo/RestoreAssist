import { describe, expect, it, vi, afterEach } from "vitest";
import * as invoiceNumber from "../invoice-number";
import { withBillingNumberCollisionRetry } from "../billing-collision-retry";

describe("withBillingNumberCollisionRetry", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("repairs counters once on P2002 then retries", async () => {
    const repairSpy = vi
      .spyOn(invoiceNumber, "repairBillingSeriesCounters")
      .mockResolvedValue(undefined);
    let calls = 0;
    const client = {
      $transaction: async (fn: (tx: object) => Promise<void>) => {
        await fn({});
      },
    };
    const result = await withBillingNumberCollisionRetry(
      client,
      async () => "series_owner",
      async () => {
        calls += 1;
        if (calls === 1) throw { code: "P2002" };
        return "created";
      },
    );
    expect(result).toBe("created");
    expect(calls).toBe(2);
    expect(repairSpy).toHaveBeenCalledWith({}, "series_owner");
  });

  it("does not retry on non-P2002 errors", async () => {
    const repairSpy = vi.spyOn(invoiceNumber, "repairBillingSeriesCounters");
    await expect(
      withBillingNumberCollisionRetry(
        { $transaction: async () => {} },
        async () => "s",
        async () => {
          throw new Error("network");
        },
      ),
    ).rejects.toThrow("network");
    expect(repairSpy).not.toHaveBeenCalled();
  });
});