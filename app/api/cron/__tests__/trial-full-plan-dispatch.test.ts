/**
 * Trial full plan (D-030) — background crons check the owner's integration
 * access before doing external work for a connected Integration row.
 *
 * A connection made during a trial stays CONNECTED when the trial ends (the
 * trial full plan is read-time; nothing is written for it). The crons must ask
 * the one rule, checkIntegrationAccess, and skip a row whose owner no longer
 * has access, without deleting it or changing its status. The guard here is
 * the real one, judged on the owner's User row.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";

const DAY = 24 * 60 * 60 * 1000;

const h = vi.hoisted(() => ({
  users: {} as Record<string, Record<string, unknown>>,
  failingUser: null as string | null,
  integrationFindMany: vi.fn(),
  integrationUpdate: vi.fn(),
  integrationUpdateMany: vi.fn(),
  invoiceFindMany: vi.fn(),
  invoiceUpdate: vi.fn(),
  queueInvoiceSync: vi.fn(),
  getValidXeroAccessToken: vi.fn(),
}));

vi.mock("@/lib/integrations/dev-mode", () => ({ isIntegrationDevMode: () => false }));
// Only the "founding" owner holds a READY workspace with a Founding Trial grant.
vi.mock("@/lib/entitlements/require-addon", () => ({
  getReadyWorkspaceOwnedBy: async (ownerId: string) =>
    ownerId === "founding" ? { id: "ws-founding", name: "Founding" } : null,
}));
vi.mock("@/lib/prisma", () => ({
  prisma: {
    user: {
      findUnique: async ({ where }: { where: { id: string } }) => {
        if (where.id === h.failingUser) throw new Error("database unavailable");
        return h.users[where.id] ?? null;
      },
    },
    featureEntitlement: {
      findUnique: async () => ({
        active: true,
        stripePriceId: "complimentary:founding-trial",
        workspace: { ownerId: "founding", status: "READY" },
      }),
    },
    integration: {
      findMany: (...a: unknown[]) => h.integrationFindMany(...a),
      update: (...a: unknown[]) => h.integrationUpdate(...a),
      updateMany: (...a: unknown[]) => h.integrationUpdateMany(...a),
    },
    invoice: {
      findMany: (...a: unknown[]) => h.invoiceFindMany(...a),
      update: (...a: unknown[]) => h.invoiceUpdate(...a),
      // RA-8807: the settle owner re-reads the invoice under a row lock and
      // writes the payment row with it.
      findFirst: async () => ({ status: "SENT", amountPaid: 0, amountDue: 1000, totalIncGST: 1000, lineItems: [], currency: "AUD", userId: "paid" }),
      count: async () => 1,
    },
    invoicePayment: {
      create: async () => ({ id: "payment-row" }),
      findMany: async () => [],
      aggregate: async () => ({ _sum: { amount: null } }),
    },
    invoiceAuditLog: { create: async () => ({}), findMany: async () => [], findFirst: async () => null },
    $queryRaw: async () => [],
    cronJobRun: {
      findFirst: async () => null,
      create: async () => ({ id: "run_1" }),
      update: async () => ({}),
    },
    $executeRaw: async () => 0,
    $transaction(claim: (tx: unknown) => unknown) {
      return claim(this);
    },
  },
}));
vi.mock("@/lib/integrations/sync-queue", () => ({
  queueInvoiceSync: (...a: unknown[]) => h.queueInvoiceSync(...a),
}));
vi.mock("@/lib/integrations/zoho/queue", () => ({
  processZohoSyncBatch: async () => ({ processed: 0, failed: 0 }),
}));
vi.mock("@/lib/integrations/xero/webhook-processor", () => ({
  processXeroWebhookBatch: async () => ({ processed: 0, failed: 0, skipped: 0 }),
}));
vi.mock("@/lib/services/xero/credentials", () => ({
  getValidXeroAccessToken: (...a: unknown[]) => h.getValidXeroAccessToken(...a),
}));

import { GET as syncInvoices } from "../sync-invoices/route";
import { GET as syncXeroPayments } from "../sync-xero-payments/route";

const SECRET = "test-cron-secret";

function cron(path: string) {
  return new NextRequest(`http://localhost/api/cron/${path}`, {
    method: "GET",
    headers: { authorization: `Bearer ${SECRET}` },
  });
}

function ownerRow(id: string, plan: Record<string, unknown>) {
  return {
    id,
    role: "ADMIN",
    organization: null,
    subscriptionStatus: null,
    subscriptionPlan: null,
    subscriptionEndsAt: null,
    trialEndsAt: null,
    lifetimeAccess: false,
    ...plan,
  };
}

const OWNERS = {
  "ended-trial": { subscriptionStatus: "TRIAL", trialEndsAt: new Date(Date.now() - DAY) },
  paid: { subscriptionStatus: "ACTIVE" },
  "current-trial": { subscriptionStatus: "TRIAL", trialEndsAt: new Date(Date.now() + 20 * DAY) },
  founding: { subscriptionStatus: "TRIAL", trialEndsAt: new Date(Date.now() + 20 * DAY) },
} as const;

function xeroRow(owner: keyof typeof OWNERS, workspaceId: string | null = null) {
  return {
    id: `xero-${owner}${workspaceId ? `-${workspaceId}` : ""}`,
    userId: owner,
    workspaceId,
    provider: "XERO",
    name: "Xero",
    icon: null,
    config: null,
    status: "CONNECTED",
    tenantId: "tenant-1",
    realmId: null,
    companyId: null,
    tokenExpiresAt: null,
    lastSyncAt: null,
  };
}

let warn: ReturnType<typeof vi.spyOn>;

beforeEach(() => {
  vi.clearAllMocks();
  vi.stubEnv("CRON_SECRET", SECRET);
  h.users = Object.fromEntries(
    Object.entries(OWNERS).map(([id, plan]) => [id, ownerRow(id, plan)]),
  );
  h.failingUser = null;
  h.integrationUpdate.mockResolvedValue({});
  h.integrationUpdateMany.mockResolvedValue({ count: 0 });
  h.invoiceFindMany.mockResolvedValue([
    { id: "inv-1", invoiceNumber: "INV-1", status: "SENT", externalInvoiceId: "x-1" },
  ]);
  h.invoiceUpdate.mockResolvedValue({});
  h.queueInvoiceSync.mockResolvedValue("job-1");
  h.getValidXeroAccessToken.mockResolvedValue({ ok: true, data: "xero-token" });
  vi.stubGlobal(
    "fetch",
    vi.fn(async () => ({
      ok: true,
      status: 200,
      json: async () => ({ Invoices: [{ InvoiceID: "x-1", Status: "PAID", Total: 10, AmountPaid: 10, AmountDue: 0, AmountCredited: 0, Payments: [{ PaymentID: "p-1", Amount: 10 }] }] }),
    })),
  );
  warn = vi.spyOn(console, "warn").mockImplementation(() => {});
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  warn.mockRestore();
});

describe("/api/cron/sync-invoices", () => {
  it("skips an ended-trial owner's connected Xero row, leaving the row alone", async () => {
    h.integrationFindMany.mockResolvedValue([xeroRow("ended-trial")]);
    await syncInvoices(cron("sync-invoices"));
    expect(h.invoiceFindMany).not.toHaveBeenCalled();
    expect(h.queueInvoiceSync).not.toHaveBeenCalled();
    expect(h.integrationUpdate).not.toHaveBeenCalled();
    expect(h.integrationUpdateMany).not.toHaveBeenCalled();
    expect(warn).toHaveBeenCalledWith(expect.stringContaining("xero-ended-trial"));
  });

  it.each(["paid", "current-trial"] as const)("still syncs a %s owner's row", async (owner) => {
    h.integrationFindMany.mockResolvedValue([xeroRow(owner)]);
    await syncInvoices(cron("sync-invoices"));
    expect(h.queueInvoiceSync).toHaveBeenCalledExactlyOnceWith("inv-1", "XERO", "NORMAL");
  });
});

describe("/api/cron/sync-invoices — Founding Trial binding and failed checks", () => {
  it("syncs a Founding Trial connection bound to the grant's workspace", async () => {
    h.integrationFindMany.mockResolvedValue([xeroRow("founding", "ws-founding")]);
    await syncInvoices(cron("sync-invoices"));
    expect(h.queueInvoiceSync).toHaveBeenCalledTimes(1);
  });

  it("skips a Founding Trial owner's connection outside the grant's workspace", async () => {
    // The interactive routes select only the grant's workspace for this owner.
    h.integrationFindMany.mockResolvedValue([xeroRow("founding")]);
    await syncInvoices(cron("sync-invoices"));
    expect(h.queueInvoiceSync).not.toHaveBeenCalled();
    expect(warn).toHaveBeenCalledWith(expect.stringContaining("xero-founding"));
  });

  it("a failed access check for one row does not stop the next row", async () => {
    h.failingUser = "ended-trial";
    h.integrationFindMany.mockResolvedValue([xeroRow("ended-trial"), xeroRow("paid")]);
    await syncInvoices(cron("sync-invoices"));
    expect(h.queueInvoiceSync).toHaveBeenCalledTimes(1);
    expect(h.integrationUpdate).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ where: { id: "xero-paid" } }),
    );
  });
});

describe("/api/cron/sync-xero-payments polling", () => {
  it("skips an ended-trial owner's connected Xero row before any Xero call", async () => {
    h.integrationFindMany.mockResolvedValue([xeroRow("ended-trial")]);
    await syncXeroPayments(cron("sync-xero-payments"));
    expect(h.getValidXeroAccessToken).not.toHaveBeenCalled();
    expect(fetch).not.toHaveBeenCalled();
    expect(h.invoiceUpdate).not.toHaveBeenCalled();
    expect(h.integrationUpdate).not.toHaveBeenCalled();
    expect(warn).toHaveBeenCalledWith(expect.stringContaining("xero-ended-trial"));
  });

  it.each(["paid", "current-trial"] as const)("still polls a %s owner's row", async (owner) => {
    h.integrationFindMany.mockResolvedValue([xeroRow(owner)]);
    await syncXeroPayments(cron("sync-xero-payments"));
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(h.invoiceUpdate).toHaveBeenCalledTimes(1);
  });
});
