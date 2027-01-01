import { describe, expect, it, vi, beforeEach, afterEach } from "vitest";

// RA-8494: the caller here may see money; the money rule is proven in
// technician-no-money.test.ts (see lib/auth/__mocks__/redact-money.ts).
vi.mock("@/lib/auth/own-records", () =>
  import("@/lib/auth/__tests__/helpers/own-records-current-member"),
);
vi.mock("@/lib/auth/redact-money");
import { NextRequest } from "next/server";

/**
 * P1-MNY-01 C3 — the invoice page is a client component, so it cannot read
 * the server flag or the firm's Stripe state itself. GET /api/invoices/[id]
 * carries `onlinePayment: { available, reason }` and the page shows Pay Online
 * only when `available` is true. A missing precondition must come back as
 * unavailable (button hidden), and never leak the connected account id.
 */

vi.mock("next-auth", () => ({ getServerSession: vi.fn() }));
vi.mock("@/lib/auth", () => ({ authOptions: {} }));
vi.mock("@/lib/audit-log", () => ({ recordMutationAudit: vi.fn() }));

const tenantOwner = vi.hoisted(() => vi.fn());
vi.mock("@/lib/organization-credits", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/organization-credits")>()),
  getResourceTenantOwner: tenantOwner,
}));

vi.mock("@/lib/prisma", () => {
  const prisma = {
    $transaction: (read: (tx: unknown) => unknown) => read(prisma),
    user: { findUnique: vi.fn(async () => null) },
    invoice: { findUnique: vi.fn() },
    workspace: { findUnique: vi.fn() },
    featureEntitlement: { findUnique: vi.fn() },
  };
  return { prisma };
});

import { getServerSession } from "next-auth";
import { prisma } from "@/lib/prisma";
import { GET } from "../route";

const mockSession = getServerSession as unknown as ReturnType<typeof vi.fn>;
const p = prisma as unknown as {
  invoice: { findUnique: ReturnType<typeof vi.fn> };
  workspace: { findUnique: ReturnType<typeof vi.fn> };
  featureEntitlement: { findUnique: ReturnType<typeof vi.fn> };
};

async function get() {
  const res = await GET(new NextRequest("http://localhost/api/invoices/inv_1"), {
    params: Promise.resolve({ id: "inv_1" }),
  });
  expect(res.status).toBe(200);
  return (await res.json()).invoice;
}

beforeEach(() => {
  vi.clearAllMocks();
  process.env.INVOICE_ONLINE_PAYMENT_ENABLED = "true";
  mockSession.mockResolvedValue({ user: { id: "u_1" } });
  p.invoice.findUnique.mockResolvedValue({
    id: "inv_1",
    userId: "u_1",
    workspaceId: "ws_A",
    status: "SENT",
    totalIncGST: 11000,
    amountPaid: 0,
    amountDue: 11000,
  });
  p.featureEntitlement.findUnique.mockResolvedValue({ id: "fe", active: true });
  p.workspace.findUnique.mockResolvedValue({
    id: "ws_A",
    stripeConnectAccountId: "acct_A",
    stripeConnectChargesEnabled: true,
  });
});

afterEach(() => {
  delete process.env.INVOICE_ONLINE_PAYMENT_ENABLED;
});

describe("GET /api/invoices/[id] onlinePayment", () => {
  it("reports available for a fully enabled firm, without the account id", async () => {
    const invoice = await get();
    expect(invoice.onlinePayment).toEqual({ available: true });
    expect(JSON.stringify(invoice)).not.toContain("acct_A");
  });

  it("reports unavailable with the flag off", async () => {
    delete process.env.INVOICE_ONLINE_PAYMENT_ENABLED;
    const invoice = await get();
    expect(invoice.onlinePayment).toEqual({ available: false, reason: "FLAG_OFF" });
  });

  it("reports unavailable with no add-on", async () => {
    p.featureEntitlement.findUnique.mockResolvedValue(null);
    expect((await get()).onlinePayment).toEqual({
      available: false,
      reason: "NO_ADDON",
    });
  });

  it("reports unavailable when charges are disabled", async () => {
    p.workspace.findUnique.mockResolvedValue({
      id: "ws_A",
      stripeConnectAccountId: "acct_A",
      stripeConnectChargesEnabled: false,
    });
    expect((await get()).onlinePayment).toEqual({
      available: false,
      reason: "CHARGES_DISABLED",
    });
  });

  it("reports unavailable for an invoice whose business cannot be proven", async () => {
    tenantOwner.mockResolvedValue(null);
    p.invoice.findUnique.mockResolvedValue({
      id: "inv_1",
      userId: "u_1",
      workspaceId: null,
      status: "SENT",
      totalIncGST: 11000,
      amountPaid: 0,
      amountDue: 11000,
    });
    expect((await get()).onlinePayment).toEqual({
      available: false,
      reason: "NO_WORKSPACE",
    });
  });
});
