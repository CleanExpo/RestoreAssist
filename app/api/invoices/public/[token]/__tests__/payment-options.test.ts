import { beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";
import { invoiceIssuer } from "@/lib/invoices/invoice-issuer";
import { mintPublicToken } from "@/lib/invoices/public-token";

/**
 * The public invoice page learns whether it may show Pay now and the finance
 * link, beside the unchanged public DTO. It is told yes or no only, never why
 * the restorer cannot take payment.
 */

vi.mock("@/lib/rate-limiter", () => ({ applyRateLimit: vi.fn().mockResolvedValue(null) }));
const { findFirst, findUnique, updateMany, onlinePayment, credit } = vi.hoisted(() => ({
  findFirst: vi.fn(),
  findUnique: vi.fn(),
  updateMany: vi.fn(),
  onlinePayment: vi.fn(),
  credit: vi.fn(),
}));
vi.mock("@/lib/prisma", () => {
  const prisma = {
    invoice: { findFirst, findUnique, updateMany },
    invoiceAuditLog: { findFirst: credit },
    $transaction: (work: (tx: unknown) => unknown) => work(prisma),
  };
  return { prisma };
});
vi.mock("@/lib/invoices/invoice-issuer", () => ({ invoiceIssuer: vi.fn(async () => null) }));
vi.mock("@/lib/invoices/online-payment-availability", () => ({
  getInvoiceOnlinePayment: (...a: unknown[]) => onlinePayment(...a),
}));

import { GET } from "../route";

const minted = mintPublicToken();
const origin = { workspaceId: null, userId: "u_1", createdAt: new Date("2026-12-01T00:00:00Z") };
const row = (over: Record<string, unknown> = {}) => ({
  id: "inv_1",
  invoiceNumber: "INV-1",
  status: "SENT",
  invoiceDate: new Date(),
  dueDate: new Date(),
  customerName: "Test Customer",
  customerEmail: "customer@example.com",
  customerAddress: null,
  customerABN: null,
  subtotalExGST: 300_000,
  gstAmount: 30_000,
  totalIncGST: 330_000,
  amountPaid: 0,
  amountDue: 330_000,
  currency: "AUD",
  terms: null,
  footer: null,
  lineItems: [],
  user: null,
  publicToken: minted.token,
  publicTokenExpiresAt: minted.expiresAt,
  ...over,
});
const call = () =>
  GET(new NextRequest(`http://localhost/api/invoices/public/${minted.token}`), {
    params: Promise.resolve({ token: minted.token }),
  });

beforeEach(() => {
  vi.clearAllMocks();
  delete process.env.FINANCE_PARTNER_URL;
  updateMany.mockResolvedValue({ count: 0 });
  findUnique.mockResolvedValue(origin);
  credit.mockResolvedValue(null);
  onlinePayment.mockResolvedValue({ available: true, workspaceId: "ws_A", stripeAccountId: "acct_firm" });
});

describe("public invoice payment options", () => {
  it("offers Pay now when the restorer takes online payment, and no finance link by default", async () => {
    findFirst.mockResolvedValue(row());
    const json = await (await call()).json();
    expect(json.payment).toEqual({ online: true, financeUrl: null });
    // The maker and date decide whose invoice it is when it has no workspace.
    expect(onlinePayment).toHaveBeenCalledWith(origin);
    expect(findUnique.mock.calls[0][0].select).toEqual({ workspaceId: true, userId: true, createdAt: true });
  });

  it("offers the finance link only when this server sets a partner and $2,750+ is owing", async () => {
    process.env.FINANCE_PARTNER_URL = "https://partner.example.com/apply";
    findFirst.mockResolvedValue(row());
    expect((await (await call()).json()).payment.financeUrl).toBe("https://partner.example.com/apply");
    findFirst.mockResolvedValue(row({ amountDue: 100_000 }));
    expect((await (await call()).json()).payment.financeUrl).toBeNull();
  });

  it("asks for another try, rather than showing figures that don't add up, when the credit can't be read", async () => {
    findFirst.mockResolvedValue(row({ amountDue: 100_000 }));
    credit.mockRejectedValueOnce(new Error("db down"));
    vi.spyOn(console, "error").mockImplementation(() => {});
    const res = await call();
    expect(res.status).toBe(503);
    expect(res.headers.get("Retry-After")).toBe("60");
    expect(await res.json()).not.toHaveProperty("invoice");
  });

  it("offers nothing for a paid invoice and does not look up payment", async () => {
    findFirst.mockResolvedValue(row({ status: "PAID", amountDue: 0, amountPaid: 330_000 }));
    const json = await (await call()).json();
    expect(json.payment).toEqual({ online: false, financeUrl: null });
    expect(onlinePayment).not.toHaveBeenCalled();
  });

  it("asks for another try, rather than showing an invoice from nobody, when its seller can't be read", async () => {
    findFirst.mockResolvedValue(row());
    vi.spyOn(console, "error").mockImplementation(() => {});
    findUnique.mockRejectedValueOnce(new Error("db down"));
    expect((await call()).status).toBe(503);
    vi.mocked(invoiceIssuer).mockRejectedValueOnce(new Error("db down"));
    const res = await call();
    expect(res.status).toBe(503);
    expect(await res.json()).not.toHaveProperty("invoice");
  });

  it("still shows the invoice when the payment lookup fails", async () => {
    findFirst.mockResolvedValue(row());
    onlinePayment.mockRejectedValueOnce(new Error("db down"));
    vi.spyOn(console, "error").mockImplementation(() => {});
    const res = await call();
    expect(res.status).toBe(200);
    expect((await res.json()).payment.online).toBe(false);
  });
});
