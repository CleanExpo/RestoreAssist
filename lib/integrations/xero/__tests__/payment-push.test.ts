/**
 * CRM audit fix 2 (17/12/2026): payments recorded in RestoreAssist go to Xero.
 * Off until switched on, Bookkeeping add-on only, only payments recorded after
 * switch-on, never another business's payments, never twice, never abandoned
 * (RA-9211).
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

import { MAX_QUICK_ATTEMPTS, SLOW_RETRY_MS, STALE_CLAIM_MS, paymentMark, pushPaymentsToXero } from "../payment-push";

const integ = { id: "integ-a", userId: "owner_a", workspaceId: "ws_a", tenantId: "tenant-a" };
const FROM = new Date("2026-12-17T00:00:00Z");
const payment = {
  id: "pay_1",
  amount: 55025,
  paymentDate: new Date("2026-12-18T00:00:00Z"),
  paymentMethod: "BANK_TRANSFER",
  reference: "EFT 123",
  externalPushStatus: null as string | null,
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
      Reference: "EFT 123 (RA pay_1)",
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

describe("never entered twice in Xero (RA-9211)", () => {
  /** A Xero that answers each path from a table, and records the calls. */
  function xero(routes: Record<string, { status?: number; body: unknown }>) {
    const f = vi.fn(async (url: string, init?: RequestInit) => {
      const key = `${init?.method ?? "GET"} ${String(url).split("/api.xro/2.0")[1]}`;
      const hit = routes[key];
      if (!hit) throw new Error(`unexpected call ${key}`);
      const status = hit.status ?? 200;
      return { ok: status < 300, status, json: async () => hit.body };
    });
    vi.stubGlobal("fetch", f);
    return f;
  }
  const retry = { ...payment, externalPushStatus: "FAILED", externalPushAttempts: 1 };
  const puts = (f: ReturnType<typeof xero>) => f.mock.calls.filter(([, i]) => i?.method === "PUT");

  it("adopts a payment Xero took although its answer was lost", async () => {
    m.paymentFindMany.mockResolvedValue([retry]);
    const f = xero({
      "GET /Invoices/xero-inv-1": { body: { Invoices: [{ Payments: [{ PaymentID: "xp_9", Amount: 550.25 }] }] } },
      "GET /Payments/xp_9": { body: { Payments: [{ PaymentID: "xp_9", Reference: `EFT 123 ${paymentMark("pay_1")}`, Status: "AUTHORISED" }] } },
    });
    const r = await pushPaymentsToXero(integ, "tok");
    expect(puts(f)).toHaveLength(0);
    expect(m.paymentUpdate.mock.calls[0][0].data).toMatchObject({ externalPaymentId: "xp_9", externalPushStatus: "SENT" });
    expect(r.sent).toBe(1);
  });

  it("sends again when Xero does not have it, even beside one of the same amount", async () => {
    m.paymentFindMany.mockResolvedValue([retry]);
    const f = xero({
      "GET /Invoices/xero-inv-1": { body: { Invoices: [{ Payments: [{ PaymentID: "xp_other", Amount: 550.25 }] }] } },
      "GET /Payments/xp_other": { body: { Payments: [{ PaymentID: "xp_other", Reference: "typed by the bookkeeper" }] } },
      "PUT /Payments": { body: { Payments: [{ PaymentID: "xp_new" }] } },
    });
    await pushPaymentsToXero(integ, "tok");
    expect(puts(f)).toHaveLength(1);
    expect(m.paymentUpdate.mock.calls[0][0].data).toMatchObject({ externalPaymentId: "xp_new" });
  });

  it.each([
    ["the invoice cannot be read", { "GET /Invoices/xero-inv-1": { status: 503, body: {} } }],
    ["a payment on it cannot be read", {
      "GET /Invoices/xero-inv-1": { body: { Invoices: [{ Payments: [{ PaymentID: "xp_9", Amount: 550.25 }] }] } },
      "GET /Payments/xp_9": { status: 500, body: null },
    }],
  ])("sends nothing on a second try when %s", async (_l, routes) => {
    m.paymentFindMany.mockResolvedValue([retry]);
    const f = xero(routes);
    const r = await pushPaymentsToXero(integ, "tok");
    expect(puts(f)).toHaveLength(0);
    expect(m.paymentUpdate.mock.calls[0][0].data.externalPushStatus).toBe("FAILED");
    expect(r.failed).toBe(1);
  });

  it("keeps the mark when a long reference has to be cut", async () => {
    m.paymentFindMany.mockResolvedValue([{ ...payment, reference: "R".repeat(400) }]);
    const f = xeroAnswers({ Payments: [{ PaymentID: "xp_1" }] });
    await pushPaymentsToXero(integ, "tok");
    const reference = JSON.parse(f.mock.calls[0][1].body).Payments[0].Reference as string;
    expect(reference).toHaveLength(255);
    expect(reference.endsWith(paymentMark("pay_1"))).toBe(true);
  });

  it("gives every call to Xero a time limit", async () => {
    const f = xeroAnswers({ Payments: [{ PaymentID: "xp_1" }] });
    await pushPaymentsToXero(integ, "tok");
    expect(f.mock.calls[0][1].signal).toBeInstanceOf(AbortSignal);
  });
});

describe("never abandoned (RA-9211)", () => {
  it("picks up refused payments daily and claims left by a run that died", async () => {
    xeroAnswers({ Payments: [{ PaymentID: "xp_1" }] });
    const before = Date.now();
    await pushPaymentsToXero(integ, "tok");
    const or = m.paymentFindMany.mock.calls[0][0].where.OR as Array<Record<string, unknown>>;
    const age = (c: Record<string, unknown>) => before - (c.updatedAt as { lt: Date }).lt.getTime();

    expect(or).toContainEqual({ externalPushStatus: "FAILED", externalPushAttempts: { lt: MAX_QUICK_ATTEMPTS } });
    const daily = or.find((c) => c.externalPushStatus === "FAILED" && c.updatedAt)!;
    expect(age(daily) / 1000).toBeCloseTo(SLOW_RETRY_MS / 1000, -1);
    const stale = or.find((c) => c.externalPushStatus === "SENDING")!;
    expect(age(stale) / 1000).toBeCloseTo(STALE_CLAIM_MS / 1000, -1);
    // The claim repeats the rule, so two runs cannot both take a stale row.
    const claim = m.paymentUpdateMany.mock.calls[0][0].where;
    expect(claim.externalPushAttempts).toBe(0);
    expect(claim.OR).toHaveLength(or.length);
  });
});
