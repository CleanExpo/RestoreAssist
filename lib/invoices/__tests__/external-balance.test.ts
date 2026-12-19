/**
 * RA-9211: Xero's figure can reduce what is owed here, never raise it.
 */
import { describe, expect, it } from "vitest";
import { partPaymentUpdate } from "../external-balance";

const sent = { status: "SENT", totalIncGST: 100000, amountPaid: 0, amountDue: 100000 };

describe("partPaymentUpdate", () => {
  it("records a part payment Xero holds", () => {
    expect(partPaymentUpdate(sent, 60000)).toEqual({
      status: "PARTIALLY_PAID",
      amountPaid: 40000,
      amountDue: 60000,
    });
  });

  it("never raises what is owed", () => {
    const local = { ...sent, status: "PARTIALLY_PAID", amountPaid: 50000, amountDue: 50000 };
    expect(partPaymentUpdate(local, 80000)).toBeNull();
    expect(partPaymentUpdate(local, 50000)).toBeNull();
  });

  it("corrects only the status when money is recorded but the status is behind", () => {
    expect(
      partPaymentUpdate({ ...sent, amountPaid: 40000, amountDue: 60000 }, 80000),
    ).toEqual({ status: "PARTIALLY_PAID" });
  });

  it.each(["CANCELLED", "REFUNDED", "WRITTEN_OFF", "DRAFT"])(
    "never changes the status of a %s invoice",
    (status) => {
      expect(partPaymentUpdate({ ...sent, status }, 60000)).not.toHaveProperty("status");
    },
  );

  it("paid plus owing always equals the total after a change", () => {
    for (let due = 1; due < sent.totalIncGST; due += 7919) {
      const change = partPaymentUpdate(sent, due)!;
      expect(change.amountPaid! + change.amountDue!).toBe(sent.totalIncGST);
    }
  });
});
