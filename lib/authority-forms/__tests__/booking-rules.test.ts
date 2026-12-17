/**
 * Founder ruling 17/12/2026: booking rules are the business's choice. Every
 * combination of the signature and deposit switches, the override roles, and
 * the first-report release.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

const sigFindFirst = vi.fn();
const invoiceFindMany = vi.fn();
const estimateFindFirst = vi.fn();
vi.mock("@/lib/prisma", () => ({
  prisma: {
    authorityFormSignature: { findFirst: (...a: unknown[]) => sigFindFirst(...a) },
    invoice: { findMany: (...a: unknown[]) => invoiceFindMany(...a) },
    estimate: { findFirst: (...a: unknown[]) => estimateFindFirst(...a) },
  },
}));

import {
  evaluateReadiness,
  firstReportReleaseHold,
  normaliseRules,
  NO_RULES,
  requiredDepositCents,
  roleMayOverride,
  type BookingRules,
} from "../booking-rules";

const rules = (over: Partial<BookingRules>): BookingRules => ({ ...NO_RULES, ...over });

beforeEach(() => {
  vi.clearAllMocks();
  sigFindFirst.mockResolvedValue(null);
  invoiceFindMany.mockResolvedValue([]);
  estimateFindFirst.mockResolvedValue(null);
});

describe("evaluateReadiness", () => {
  it("no rules switched on: ready, and nothing is read", async () => {
    const r = await evaluateReadiness("rep-1", NO_RULES);
    expect(r.ready).toBe(true);
    expect(sigFindFirst).not.toHaveBeenCalled();
    expect(invoiceFindMany).not.toHaveBeenCalled();
  });

  it("signature required and unsigned: blocked", async () => {
    const r = await evaluateReadiness("rep-1", rules({ bookingRequiresSignedAuthority: true }));
    expect(r.ready).toBe(false);
    expect(r.reasons[0]).toMatch(/hasn't signed/);
    // The signature is looked up on THIS job only.
    expect(sigFindFirst.mock.calls[0][0].where.instance.reportId).toBe("rep-1");
    expect(sigFindFirst.mock.calls[0][0].where.signatoryRole).toBe("CLIENT");
  });

  it("signature required and signed: ready", async () => {
    sigFindFirst.mockResolvedValue({ id: "sig-1" });
    const r = await evaluateReadiness("rep-1", rules({ bookingRequiresSignedAuthority: true }));
    expect(r.ready).toBe(true);
  });

  it("fixed deposit $275: $274.99 paid stays blocked, $275 paid is ready", async () => {
    const r1 = rules({ bookingRequiresDeposit: true, bookingDepositMode: "FIXED", bookingDepositCents: 27500 });
    invoiceFindMany.mockResolvedValue([{ amountPaid: 27499, amountDue: 1, status: "PARTIALLY_PAID" }]);
    const below = await evaluateReadiness("rep-1", r1, "AU", { showAmounts: true });
    expect(below.ready).toBe(false);
    expect(below.reasons[0]).toMatch(/\$275\.00/);
    // RA-8494: without showAmounts (a caller who may not see money) the reason
    // names the deposit but no dollar figure.
    const hidden = await evaluateReadiness("rep-1", r1);
    expect(hidden.ready).toBe(false);
    expect(hidden.reasons[0]).toMatch(/deposit/i);
    expect(hidden.reasons.join(" ")).not.toMatch(/\$|\d/);
    invoiceFindMany.mockResolvedValue([{ amountPaid: 27500, amountDue: 0, status: "PAID" }]);
    expect((await evaluateReadiness("rep-1", r1)).ready).toBe(true);
  });

  it("deposit required but no amount set: blocked with a plain reason", async () => {
    const r = await evaluateReadiness("rep-1", rules({ bookingRequiresDeposit: true, bookingDepositMode: "FIXED" }));
    expect(r.ready).toBe(false);
    expect(r.reasons[0]).toMatch(/no deposit amount/);
  });

  it("percentage deposit: 50% of a $1,000 quote needs $500", async () => {
    const r1 = rules({ bookingRequiresDeposit: true, bookingDepositMode: "PERCENT", bookingDepositPercent: 50 });
    estimateFindFirst.mockResolvedValue({ totalIncGST: 1000 });
    invoiceFindMany.mockResolvedValue([{ amountPaid: 40000, amountDue: 60000, status: "PARTIALLY_PAID" }]);
    expect((await evaluateReadiness("rep-1", r1)).ready).toBe(false);
    invoiceFindMany.mockResolvedValue([{ amountPaid: 50000, amountDue: 50000, status: "PARTIALLY_PAID" }]);
    expect((await evaluateReadiness("rep-1", r1)).ready).toBe(true);
  });

  it("percentage deposit with no quote: blocked, says why", async () => {
    const r = await evaluateReadiness(
      "rep-1",
      rules({ bookingRequiresDeposit: true, bookingDepositMode: "PERCENT", bookingDepositPercent: 50 }),
    );
    expect(r.ready).toBe(false);
    expect(r.reasons[0]).toMatch(/no quote/);
  });

  it("both rules on: needs both; payments on cancelled invoices don't count", async () => {
    const r1 = rules({
      bookingRequiresSignedAuthority: true,
      bookingRequiresDeposit: true,
      bookingDepositMode: "FIXED",
      bookingDepositCents: 27500,
    });
    sigFindFirst.mockResolvedValue({ id: "sig-1" });
    invoiceFindMany.mockResolvedValue([]);
    const unpaid = await evaluateReadiness("rep-1", r1);
    expect(unpaid.ready).toBe(false);
    expect(unpaid.reasons).toHaveLength(1);
    // The query itself excludes void invoices.
    expect(invoiceFindMany.mock.calls[0][0].where.status.notIn).toEqual(
      expect.arrayContaining(["CANCELLED", "WRITTEN_OFF", "REFUNDED"]),
    );
    expect(invoiceFindMany.mock.calls[0][0].where.reportId).toBe("rep-1");
  });
});

describe("requiredDepositCents", () => {
  it("is zero when no deposit is required", () => {
    expect(requiredDepositCents(NO_RULES, { paidCents: 0, paidInFull: false, quoteCents: null })).toBe(0);
  });
  it("rounds a percentage up to the cent", () => {
    expect(
      requiredDepositCents(
        rules({ bookingRequiresDeposit: true, bookingDepositMode: "PERCENT", bookingDepositPercent: 33 }),
        { paidCents: 0, paidInFull: false, quoteCents: 1001 },
      ),
    ).toBe(331);
  });
});

describe("roleMayOverride", () => {
  it("owner only: a manager can't", () => {
    const r = rules({ bookingOverrideRole: "OWNER" });
    expect(roleMayOverride("ADMIN", r)).toBe(true);
    expect(roleMayOverride("MANAGER", r)).toBe(false);
    expect(roleMayOverride("USER", r)).toBe(false);
  });
  it("owner or manager: a technician still can't", () => {
    const r = rules({ bookingOverrideRole: "OWNER_OR_MANAGER" });
    expect(roleMayOverride("MANAGER", r)).toBe(true);
    expect(roleMayOverride("USER", r)).toBe(false);
    expect(roleMayOverride(null, r)).toBe(false);
  });
});

describe("firstReportReleaseHold", () => {
  it("NONE never holds", async () => {
    expect(await firstReportReleaseHold("rep-1", NO_RULES)).toBeNull();
  });
  it("FULL_PAID holds until every live invoice is paid", async () => {
    const r = rules({ firstReportRelease: "FULL_PAID" });
    invoiceFindMany.mockResolvedValue([{ amountPaid: 100, amountDue: 900, status: "PARTIALLY_PAID" }]);
    expect(await firstReportReleaseHold("rep-1", r)).toMatch(/paid in full/);
    invoiceFindMany.mockResolvedValue([{ amountPaid: 1000, amountDue: 0, status: "PAID" }]);
    expect(await firstReportReleaseHold("rep-1", r)).toBeNull();
  });
  it("FULL_PAID with no invoice at all holds", async () => {
    expect(await firstReportReleaseHold("rep-1", rules({ firstReportRelease: "FULL_PAID" }))).not.toBeNull();
  });
  it("DEPOSIT_PAID uses the business's minimum deposit", async () => {
    const r = rules({
      firstReportRelease: "DEPOSIT_PAID",
      bookingRequiresDeposit: true,
      bookingDepositMode: "FIXED",
      bookingDepositCents: 27500,
    });
    invoiceFindMany.mockResolvedValue([{ amountPaid: 10000, amountDue: 90000, status: "PARTIALLY_PAID" }]);
    expect(await firstReportReleaseHold("rep-1", r)).toMatch(/deposit/);
    invoiceFindMany.mockResolvedValue([{ amountPaid: 27500, amountDue: 72500, status: "PARTIALLY_PAID" }]);
    expect(await firstReportReleaseHold("rep-1", r)).toBeNull();
  });
});

describe("normaliseRules", () => {
  it("a missing workspace row means no rules", () => {
    expect(normaliseRules(null)).toEqual(NO_RULES);
  });
  it("unknown values fall back to safe defaults", () => {
    const r = normaliseRules({ bookingOverrideRole: "ANYONE", firstReportRelease: "WHENEVER" });
    expect(r.bookingOverrideRole).toBe("OWNER_OR_MANAGER");
    expect(r.firstReportRelease).toBe("NONE");
  });
});
