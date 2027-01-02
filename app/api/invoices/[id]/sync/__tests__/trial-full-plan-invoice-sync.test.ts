/**
 * Trial full plan (D-030) — POST /api/invoices/[id]/sync pushes an invoice to
 * Xero, QuickBooks or MYOB on a user's request. A business with paid history
 * (PAST_DUE, ACTIVE with a stale end date, and so on) is allowed exactly as
 * before RA-8728. A business that never paid is judged by the real
 * checkIntegrationAccess (with the provider, so a Founding Trial is judged for
 * its bookkeeping provider) and refused with createSubscriptionRequiredResponse
 * (403) once its trial has ended. A Founding Trial allowance covers only the
 * invoice in the workspace its grant is bound to.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";

const DAY = 24 * 60 * 60 * 1000;

const h = vi.hoisted(() => ({
  users: {} as Record<string, Record<string, unknown>>,
  workspace: null as null | { id: string; name: string },
  grant: null as null | Record<string, unknown>,
  sessionUser: "owner",
  integrationFindMany: vi.fn(),
  invoiceFindUnique: vi.fn(),
  invoiceUpdate: vi.fn(),
  syncInvoiceToXero: vi.fn(),
}));

vi.mock("next-auth", () => ({ getServerSession: async () => ({ user: { id: h.sessionUser } }) }));
vi.mock("@/lib/auth", () => ({ authOptions: {} }));
vi.mock("@/lib/idempotency", () => ({
  neverReplayed: (response: Response) => response,
  withIdempotency: (req: NextRequest, _id: unknown, fn: (raw: string) => unknown) => req.text().then(fn),
}));
vi.mock("@/lib/integrations/dev-mode", () => ({ isIntegrationDevMode: () => false }));
vi.mock("@/lib/entitlements/require-addon", () => ({
  getReadyWorkspaceOwnedBy: async () => h.workspace,
}));
vi.mock("@/lib/prisma", () => ({
  prisma: {
    user: { findUnique: async ({ where }: { where: { id: string } }) => h.users[where.id] ?? null },
    featureEntitlement: { findUnique: async () => h.grant },
    integration: {
      findMany: (...a: unknown[]) => h.integrationFindMany(...a),
      findFirst: async () => ({ id: "xero-1" }),
      updateMany: async () => ({ count: 1 }),
    },
    invoice: {
      findUnique: (...a: unknown[]) => h.invoiceFindUnique(...a),
      updateMany: (...a: unknown[]) => h.invoiceUpdate(...a),
    },
    invoiceAuditLog: { create: async () => ({}), findMany: async () => [] },
    integrationSyncLog: { create: async () => ({}) },
    $transaction(run: (tx: unknown) => unknown) {
      return run(this);
    },
  },
}));
vi.mock("@/lib/integrations/xero", () => ({ syncInvoiceToXero: (...a: unknown[]) => h.syncInvoiceToXero(...a) }));
vi.mock("@/lib/integrations/quickbooks", () => ({ syncInvoiceToQuickBooks: vi.fn() }));
vi.mock("@/lib/integrations/myob", () => ({ syncInvoiceToMYOB: vi.fn() }));
vi.mock("@/lib/auth/redact-money");
vi.mock("@/lib/invoices/sync-history", () => ({ idThere: async () => null, triedSince: async () => null, noteStoppedTry: async () => {} }));
// The real decision, wrapped so a test can see which row it was asked about.
vi.mock("@/lib/integrations/subscription-guard", async (importOriginal) => {
  const real = await importOriginal<typeof import("@/lib/integrations/subscription-guard")>();
  return { ...real, decideIntegrationWork: vi.fn(real.decideIntegrationWork) };
});

import { POST } from "../route";
import { COMPLIMENTARY_PRICE_ID } from "@/lib/billing/founding-trial-grant";
import { decideIntegrationWork } from "@/lib/integrations/subscription-guard";

const OWNERS: Record<string, Record<string, unknown>> = {
  "ended-trial": { subscriptionStatus: "TRIAL", trialEndsAt: new Date(Date.now() - DAY) },
  "current-trial": { subscriptionStatus: "TRIAL", trialEndsAt: new Date(Date.now() + 20 * DAY) },
  "expired-never-paid": { subscriptionStatus: "EXPIRED", trialEndsAt: new Date(Date.now() - DAY) },
  "past-due-paid": { subscriptionStatus: "PAST_DUE", subscriptionId: "sub_pd" },
  "stale-active-no-sub": { subscriptionStatus: "ACTIVE", subscriptionEndsAt: new Date(Date.now() - 3 * DAY) },
  paid: { subscriptionStatus: "ACTIVE", subscriptionId: "sub_ok" },
};

function send() {
  return POST(
    new NextRequest("http://localhost/api/invoices/inv-1/sync", {
      method: "POST",
      body: JSON.stringify({ provider: "xero" }),
    }),
    { params: Promise.resolve({ id: "inv-1" }) },
  );
}

function setup(owner: string, invoiceWorkspaceId: string | null = null) {
  h.sessionUser = owner;
  h.invoiceFindUnique.mockResolvedValue({
    id: "inv-1", status: "SENT", currency: "AUD", workspaceId: invoiceWorkspaceId, lineItems: [],
    totalIncGST: 11000, amountDue: 11000,
  });
  h.integrationFindMany.mockResolvedValue([{
    id: "xero-1", userId: owner, workspaceId: invoiceWorkspaceId, provider: "XERO", name: "Xero",
    icon: null, config: null, realmId: null, companyId: null,
    status: "CONNECTED", tenantId: "org", tokenExpiresAt: null,
  }]);
}

beforeEach(() => {
  vi.clearAllMocks();
  vi.spyOn(console, "error").mockImplementation(() => {});
  h.users = Object.fromEntries(
    Object.entries(OWNERS).map(([id, plan]) => [
      id,
      {
        id, role: "ADMIN", organization: null, subscriptionPlan: null, subscriptionEndsAt: null,
        trialEndsAt: null, lifetimeAccess: false, subscriptionId: null, ...plan,
      },
    ]),
  );
  h.workspace = null;
  h.grant = null;
  h.invoiceUpdate.mockResolvedValue({ count: 1 });
  h.syncInvoiceToXero.mockResolvedValue({ invoiceId: "xero-inv-1", total: 110, currency: "AUD" });
});

describe("POST /api/invoices/[id]/sync — interactive integration access", () => {
  it.each(["ended-trial", "expired-never-paid"])("refuses a %s owner with 403 before any push", async (owner) => {
    setup(owner);
    const res = await send();
    expect(res.status).toBe(403);
    expect((await res.json()).upgradeRequired).toBe(true);
    expect(h.syncInvoiceToXero).not.toHaveBeenCalled();
    expect(h.invoiceUpdate).not.toHaveBeenCalled();
  });

  it.each(["current-trial", "paid", "past-due-paid", "stale-active-no-sub"])("still pushes a %s owner's invoice", async (owner) => {
    setup(owner);
    const res = await send();
    expect(res.status).toBe(200);
    expect(h.syncInvoiceToXero).toHaveBeenCalledOnce();
  });

  it("decides on the exact connection row the push will use", async () => {
    setup("paid", "ws-a");
    await send();
    expect(decideIntegrationWork).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ id: "xero-1", userId: "paid", provider: "XERO", workspaceId: "ws-a" }),
    );
    expect(h.syncInvoiceToXero).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ id: "xero-1" }),
      "AU",
    );
  });

  describe("Founding Trial binding", () => {
    beforeEach(() => {
      h.workspace = { id: "ws-a", name: "A" };
      h.grant = {
        active: true,
        stripePriceId: COMPLIMENTARY_PRICE_ID,
        workspace: { ownerId: "current-trial", status: "READY" },
      };
    });

    it("refuses an invoice outside the workspace the grant is bound to", async () => {
      setup("current-trial", "ws-b");
      const res = await send();
      expect(res.status).toBe(403);
      expect(h.syncInvoiceToXero).not.toHaveBeenCalled();
    });

    it("pushes an invoice in the bound workspace", async () => {
      setup("current-trial", "ws-a");
      const res = await send();
      expect(res.status).toBe(200);
      expect(h.syncInvoiceToXero).toHaveBeenCalledOnce();
    });
  });
});
