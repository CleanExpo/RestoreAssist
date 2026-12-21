import { beforeEach, describe, expect, it, vi } from "vitest";

const workspaceFindUnique = vi.fn();
const invoiceFindMany = vi.fn();
const invoiceFindFirst = vi.fn();
const estimateFindFirst = vi.fn();
vi.mock("@/lib/prisma", () => ({
  prisma: {
    workspace: { findUnique: (...a: unknown[]) => workspaceFindUnique(...a) },
    invoice: {
      findMany: (...a: unknown[]) => invoiceFindMany(...a),
      findFirst: (...a: unknown[]) => invoiceFindFirst(...a),
    },
    estimate: { findFirst: (...a: unknown[]) => estimateFindFirst(...a) },
  },
}));

import { HELD_MESSAGE, portalReportRelease } from "../report-release";

const rules = (over: Record<string, unknown>) => ({
  autoSendAuthorityForm: false,
  authorityFormIncludeRates: false,
  bookingRequiresSignedAuthority: false,
  bookingRequiresDeposit: false,
  bookingDepositMode: null,
  bookingDepositCents: null,
  bookingDepositPercent: null,
  bookingOverrideRole: "OWNER_OR_MANAGER",
  firstReportRelease: "NONE",
  ...over,
});

beforeEach(() => {
  vi.clearAllMocks();
  invoiceFindMany.mockResolvedValue([]);
  estimateFindFirst.mockResolvedValue(null);
  invoiceFindFirst.mockResolvedValue(null);
});

describe("portalReportRelease", () => {
  it("releases straight away when the business set no condition", async () => {
    workspaceFindUnique.mockResolvedValue(rules({}));
    expect(await portalReportRelease({ id: "r1", workspaceId: "ws_a" })).toEqual({ held: false });
    expect(invoiceFindMany).not.toHaveBeenCalled();
  });

  it("releases with no rules lookup when the report has no workspace", async () => {
    expect(await portalReportRelease({ id: "r1", workspaceId: null })).toEqual({ held: false });
    expect(workspaceFindUnique).not.toHaveBeenCalled();
  });

  it("holds until the deposit is paid, with a pay link to the job's open invoice", async () => {
    workspaceFindUnique.mockResolvedValue(
      rules({ firstReportRelease: "DEPOSIT_PAID", bookingRequiresDeposit: true, bookingDepositMode: "FIXED", bookingDepositCents: 27500 }),
    );
    invoiceFindMany.mockResolvedValue([{ amountPaid: 27499, amountDue: 100000, status: "PARTIALLY_PAID" }]);
    invoiceFindFirst.mockResolvedValue({ publicToken: "tok_1", publicTokenExpiresAt: null });
    const r = await portalReportRelease({ id: "r1", workspaceId: "ws_a" });
    expect(r).toEqual({
      held: true,
      condition: "DEPOSIT_PAID",
      message: HELD_MESSAGE.DEPOSIT_PAID,
      payUrl: "/invoices/public/tok_1",
    });
  });

  it("releases once the deposit is paid", async () => {
    workspaceFindUnique.mockResolvedValue(
      rules({ firstReportRelease: "DEPOSIT_PAID", bookingRequiresDeposit: true, bookingDepositMode: "FIXED", bookingDepositCents: 27500 }),
    );
    invoiceFindMany.mockResolvedValue([{ amountPaid: 27500, amountDue: 100000, status: "PARTIALLY_PAID" }]);
    expect(await portalReportRelease({ id: "r1", workspaceId: "ws_a" })).toEqual({ held: false });
  });

  it("holds until paid in full, and offers no pay link when the invoice link has expired", async () => {
    workspaceFindUnique.mockResolvedValue(rules({ firstReportRelease: "FULL_PAID" }));
    invoiceFindMany.mockResolvedValue([{ amountPaid: 50000, amountDue: 10, status: "PARTIALLY_PAID" }]);
    invoiceFindFirst.mockResolvedValue({ publicToken: "tok_old", publicTokenExpiresAt: new Date(Date.now() - 1000) });
    const r = await portalReportRelease({ id: "r1", workspaceId: "ws_a" });
    expect(r).toMatchObject({ held: true, condition: "FULL_PAID", message: HELD_MESSAGE.FULL_PAID, payUrl: null });
  });

  it("reads only this report's own business rules and this job's invoices", async () => {
    workspaceFindUnique.mockResolvedValue(rules({ firstReportRelease: "FULL_PAID" }));
    invoiceFindMany.mockResolvedValue([{ amountPaid: 0, amountDue: 100, status: "SENT" }]);
    await portalReportRelease({ id: "r1", workspaceId: "ws_a" });
    expect(workspaceFindUnique.mock.calls[0][0].where).toEqual({ id: "ws_a" });
    expect(invoiceFindMany.mock.calls[0][0].where.reportId).toBe("r1");
    expect(invoiceFindFirst.mock.calls[0][0].where.reportId).toBe("r1");
  });
});
