import { expect, it } from "vitest";
import { ownPayments } from "../own-payments";

it("reaches split payments only when every share is on invoices in reach", () => {
  const mine = { invoice: { userId: "u_1" } };
  expect(ownPayments({ userId: "u_1" })).toEqual({
    OR: [mine, { invoiceId: null, allocations: { some: mine, every: mine } }],
  });
});
