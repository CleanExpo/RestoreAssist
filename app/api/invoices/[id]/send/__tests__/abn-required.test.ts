/**
 * RA-7649: an Australian business cannot send a tax invoice without a valid
 * ABN, and the ABN typed in Settings > Organisation counts.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";

vi.mock("next-auth", () => ({
  getServerSession: vi.fn().mockResolvedValue({ user: { id: "owner_1" } }),
}));
vi.mock("@/lib/auth", () => ({ authOptions: {} }));
vi.mock("@/lib/idempotency", () => ({
  withIdempotency: async (
    _req: NextRequest,
    _userId: string,
    handler: (raw: string) => Promise<Response>,
  ) => handler(""),
}));
vi.mock("@/lib/email/resolve-platform-config", () => ({
  isEmailServiceConfigured: () => true,
}));

const { sendEmail, invoiceFindUnique } = vi.hoisted(() => ({
  sendEmail: vi.fn(),
  invoiceFindUnique: vi.fn(),
}));
vi.mock("@/lib/email/send-transactional", () => ({ sendTransactionalEmail: sendEmail }));
vi.mock("@/lib/email", () => ({
  getFromEmail: () => "invoices@send.restoreassist.app",
  withEmailTimeout: (p: Promise<unknown>) => p,
}));

vi.mock("@/lib/prisma", () => ({
  prisma: {
    user: { findUnique: vi.fn().mockResolvedValue({ id: "owner_1", role: "ADMIN" }) },
    invoice: { findUnique: invoiceFindUnique, update: vi.fn() },
    invoiceEmail: { create: vi.fn() },
    invoiceAuditLog: { create: vi.fn() },
    $transaction: vi.fn().mockResolvedValue([]),
  },
}));

import { POST } from "../route";

function invoice(currency: string, organization: Record<string, unknown> | null) {
  return {
    id: "inv_1",
    invoiceNumber: "RA-2026-0001",
    status: "DRAFT",
    currency,
    invoiceDate: new Date(),
    dueDate: new Date(),
    totalIncGST: 11_000,
    amountDue: 11_000,
    customerName: "Client",
    customerEmail: "client@example.com",
    publicToken: null,
    lineItems: [],
    user: {
      role: "ADMIN",
      name: "Owner",
      email: "owner@coastal.example",
      businessName: "Coastal Restoration Pty Ltd",
      businessABN: null,
      organization,
    },
  };
}

function send() {
  return POST(new NextRequest("http://localhost/api/invoices/inv_1/send", { method: "POST" }), {
    params: Promise.resolve({ id: "inv_1" }),
  });
}

beforeEach(() => {
  vi.clearAllMocks();
  sendEmail.mockResolvedValue({ data: { id: "email_1" }, error: null });
});

describe("POST /api/invoices/[id]/send: ABN", () => {
  it("refuses an Australian business with no ABN, and sends nothing", async () => {
    invoiceFindUnique.mockResolvedValue(invoice("AUD", { abn: null, country: "AU", owner: null }));

    const res = await send();

    expect(res.status).toBe(409);
    expect(sendEmail).not.toHaveBeenCalled();
  });

  it("sends once the ABN is saved in Settings > Organisation", async () => {
    invoiceFindUnique.mockResolvedValue(
      invoice("AUD", { abn: "51824753556", country: "AU", owner: null }),
    );

    const res = await send();

    expect(res.status).toBe(200);
    expect(sendEmail).toHaveBeenCalledTimes(1);
  });

  it("lets a New Zealand business send without an ABN", async () => {
    invoiceFindUnique.mockResolvedValue(invoice("NZD", { abn: null, country: "NZ", owner: null }));

    const res = await send();

    expect(res.status).toBe(200);
  });
});
