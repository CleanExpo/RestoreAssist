import { describe, expect, it, vi } from "vitest";
import { refusedWithoutBilling, retryUnbilledRefusals } from "../call-cost";

describe("refusedWithoutBilling", () => {
  it.each([400, 401, 403, 404, 413, 429, 529])("%i is a refusal", (status) => {
    expect(refusedWithoutBilling({ status })).toBe(true);
  });
  it.each([
    { status: 500 },
    { status: 504 },
    { status: undefined },
    new Error("401 429 rate limit invalid key"),
    null,
    undefined,
  ])("%o may have been billed", (err) => {
    expect(refusedWithoutBilling(err)).toBe(false);
  });
});

it("hands back a refusal that asks for a long wait instead of holding the request open", async () => {
  const err = { status: 429, headers: new Headers({ "retry-after": "60" }) };
  const call = vi.fn().mockRejectedValue(err);
  await expect(retryUnbilledRefusals(call)).rejects.toBe(err);
  expect(call).toHaveBeenCalledTimes(1);
});
