/**
 * CRM audit fix 2 (17/12/2026): payments recorded in RestoreAssist go to Xero.
 * Off until switched on, Bookkeeping add-on only, only payments recorded after
 * switch-on, never another business's payments, never twice.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const m = vi.hoisted(() => ({
  settings: vi.fn(),
  paymentFindMany: vi.fn(),
  paymentUpdateMany: vi.fn(),
  paymentUpdate: vi.fn(),
  owner: vi.fn(),
  addon: vi.fn(),
}));

vi.mock("@/lib/prisma", () => ({
  prisma: {
    businessPaymentSettings: { findUnique: m.settings },
    invoicePayment: {
      findMany: m.paymentFindMany,
      updateMany: m.paymentUpdateMany,
      update: m.paymentUpdate,
    },
  },
}));
vi.mock("@/lib/invoices/payment-settings", () => ({ paymentSettingsOwnerId: m.owner }));
vi.mock("@/lib/entitlements", () => ({ requireAddon: m.addon }));

import { pushPaymentsToXero } from "../payment-push";

const integ = { id: "integ-a", userId: "owner_a", workspaceId: "ws_a", tenantId: "tenant-a" };
const FROM = new Date("2026-12-17T00:00:00Z");
const payment = {
  id: "pay_1",
  amount: 55025,
  paymentDate: new Date("2026-12-18T00:00:00Z"),
  paymentMethod: "BANK_TRANSFER",
  reference: "EFT 123",
  externalPushAttempts: 0,
  invoice: { externalInvoiceId: "xero-inv-1", invoiceNumber: "INV-1" },
};

function xeroAnswers(body: unknown, status = 200) {
  const f = vi.fn().mockResolvedValue({ ok: status < 300, status, json: async () => body });
  vi.stubGlobal("fetch", f);
  return f;
}

beforeEach(() => {
  vi.clearAllMocks();
  m.owner.mockImplementation(async (u: string) => u);
  m.settings.mockResolvedValue({ pushPaymentsToXero: true, pushPaymentsFrom: FROM, xeroPaymentAccountCode: "090" });
  m.addon.mockResolvedValue({ allowed: true });
  m.paymentFindMany.mockResolvedValue([payment]);
  m.paymentUpdateMany.mockResolvedValue({ count: 1 });
  m.paymentUpdate.mockResolvedValue({});
});
afterEach(() => vi.unstubAllGlobals());

describe("pushPaymentsToXero", () => {
  it("sends the payment in dollars with an idempotency key, and records Xero's id", async () => {
    const f = xeroAnswers({ Payments: [{ PaymentID: "xp_1" }] });

    const r = await pushPaymentsToXero(integ, "tok");

    const [url, init] = f.mock.calls[0];
    expect(url).toBe("https://api.xero.com/api.xro/2.0/Payments");
    expect(init.method).toBe("PUT");
    expect(init.headers["Idempotency-Key"]).toBe("restoreassist-payment-pay_1");
    expect(init.headers["Xero-tenant-id"]).toBe("tenant-a");
    expect(JSON.parse(init.body).Payments[0]).toEqual({
      Invoice: { InvoiceID: "xero-inv-1" },
      Account: { Code: "090" },
      Date: "2026-12-18",
      Amount: 550.25,
      Reference: "EFT 123",
    });
    expect(m.paymentUpdate).toHaveBeenCalledWith({
      where: { id: "pay_1" },
      data: expect.objectContaining({ externalPaymentId: "xp_1", externalProvider: "XERO", externalPushStatus: "SENT" }),
    });
    expect(r.sent).toBe(1);
  });

  it("asks only for this integration's business, invoices already in Xero, after switch-on, never EXTERNAL", async () => {
    xeroAnswers({ Payments: [{ PaymentID: "xp_1" }] });
    await pushPaymentsToXero(integ, "tok");
    const where = m.paymentFindMany.mock.calls[0][0].where;
    expect(where.invoice).toMatchObject({ userId: "owner_a", workspaceId: "ws_a", externalInvoiceId: { not: null } });
    expect(where.createdAt).toEqual({ gte: FROM });
    expect(where.paymentMethod).toEqual({ not: "EXTERNAL" });
    expect(where.externalPaymentId).toBeNull();
  });

  it.each([
    ["switched off", { pushPaymentsToXero: false, pushPaymentsFrom: FROM, xeroPaymentAccountCode: "090" }],
    ["no Xero bank account code", { pushPaymentsToXero: true, pushPaymentsFrom: FROM, xeroPaymentAccountCode: null }],
  ])("sends nothing when %s", async (_l, settings) => {
    const f = xeroAnswers({});
    m.settings.mockResolvedValue(settings);
    await pushPaymentsToXero(integ, "tok");
    expect(m.paymentFindMany).not.toHaveBeenCalled();
    expect(f).not.toHaveBeenCalled();
  });

  it("sends nothing without the Bookkeeping add-on", async () => {
    const f = xeroAnswers({});
    m.addon.mockResolvedValue({ allowed: false });
    await pushPaymentsToXero(integ, "tok");
    expect(m.addon).toHaveBeenCalledWith("owner_a", "BOOKKEEPING");
    expect(f).not.toHaveBeenCalled();
  });

  it("skips a payment another run has already claimed", async () => {
    const f = xeroAnswers({});
    m.paymentUpdateMany.mockResolvedValue({ count: 0 });
    const r = await pushPaymentsToXero(integ, "tok");
    expect(f).not.toHaveBeenCalled();
    expect(r.skipped).toBe(1);
  });

  it("keeps Xero's validation message on the payment when it refuses", async () => {
    xeroAnswers({ Payments: [{ ValidationErrors: [{ Message: "Account code 090 is not a bank account" }] }] }, 400);
    const r = await pushPaymentsToXero(integ, "tok");
    expect(m.paymentUpdate).toHaveBeenCalledWith({
      where: { id: "pay_1" },
      data: { externalPushStatus: "FAILED", externalPushError: "Account code 090 is not a bank account" },
    });
    expect(r.failed).toBe(1);
  });

  it("records a network failure as FAILED for the next run", async () => {
    vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new Error("socket hang up")));
    await pushPaymentsToXero(integ, "tok");
    expect(m.paymentUpdate.mock.calls[0][0].data).toMatchObject({ externalPushStatus: "FAILED", externalPushError: "socket hang up" });
  });
});
