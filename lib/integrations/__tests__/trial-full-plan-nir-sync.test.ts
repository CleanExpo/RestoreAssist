/**
 * Trial full plan (D-030) — POST /api/integrations/nir-sync pushes a report
 * to every connected provider (or one) on a user's request, including the
 * automatic call from inspection submit. Its only dispatcher,
 * syncNIRToSpecificIntegration, allows a business with paid history exactly
 * as before RA-8728; a business that never paid is judged by the real
 * checkIntegrationAccess per provider and skipped, without calling the
 * provider, once its trial has ended. A Founding Trial allowance covers only
 * the report in the workspace its grant is bound to.
 */
import { deliveryRecords } from "./helpers/delivery-records";
import { beforeEach, describe, expect, it, vi } from "vitest";

const DAY = 24 * 60 * 60 * 1000;

const h = vi.hoisted(() => ({
  users: {} as Record<string, Record<string, unknown>>,
  workspace: null as null | { id: string; name: string },
  grant: null as null | Record<string, unknown>,
  owner: "owner",
  reportWorkspaceId: null as string | null,
  syncXero: vi.fn(),
}));

vi.mock("@/lib/integrations/dev-mode", () => ({ isIntegrationDevMode: () => false }));
vi.mock("@/lib/entitlements/require-addon", () => ({
  getReadyWorkspaceOwnedBy: async () => h.workspace,
}));
const deliveries = deliveryRecords();
vi.mock("@/lib/prisma", () => ({
  prisma: {
    get idempotencyRecord() { return deliveries; },
    user: { findUnique: async ({ where }: { where: { id: string } }) => h.users[where.id] ?? null },
    featureEntitlement: { findUnique: async () => h.grant },
    report: {
      findFirst: async () => ({ id: "report-1", userId: h.owner, workspaceId: h.reportWorkspaceId }),
    },
    integration: {
      findFirst: async () => ({
        id: "xero-1", userId: h.owner, workspaceId: h.reportWorkspaceId,
        provider: "XERO", name: "Xero", tenantId: "org-1", status: "CONNECTED",
      }),
      findMany: async () => [
        { id: "xero-1", provider: "XERO", name: "Xero", tenantId: "org-1", status: "CONNECTED" },
      ],
    },
  },
}));
vi.mock("../nir-connection", () => ({
  openConnection: async (i: { tenantId?: string }) => ({ accessToken: "synthetic", company: i.tenantId ?? "" }),
}));
vi.mock("../xero/nir-sync", () => ({ syncNIRJobToXero: (...a: unknown[]) => h.syncXero(...a) }));
vi.mock("../quickbooks/nir-sync", () => ({ syncNIRJobToQuickBooks: vi.fn() }));
vi.mock("../myob/nir-sync", () => ({ syncNIRJobToMYOB: vi.fn() }));
vi.mock("../servicem8/nir-sync", () => ({ syncNIRJobToServiceM8: vi.fn() }));
vi.mock("@/lib/iicrc-inclusion-check", () => ({
  runInclusionCheck: () => ({ missing: [], claimType: "water" }),
}));
// The real decision, wrapped so a test can see which row it was asked about.
vi.mock("@/lib/integrations/subscription-guard", async (importOriginal) => {
  const real = await importOriginal<typeof import("@/lib/integrations/subscription-guard")>();
  return { ...real, decideIntegrationWork: vi.fn(real.decideIntegrationWork) };
});

import {
  syncNIRToAllConnectedIntegrations,
  syncNIRToSpecificIntegration,
} from "../nir-sync-orchestrator";
import { COMPLIMENTARY_PRICE_ID } from "@/lib/billing/founding-trial-grant";
import { decideIntegrationWork } from "@/lib/integrations/subscription-guard";

const payload = {
  reportId: "report-1",
  country: "AU" as const,
  currency: "AUD" as const,
  clientName: "Client",
  propertyAddress: "1 Test Street",
  reportNumber: "NIR-1",
  priced: true,
  stage: "estimate" as const,
  damageType: "WATER" as const,
  scopeItems: [],
  totalExGST: 0,
  gstAmount: 0,
  totalIncGST: 0,
  inspectionDate: new Date("2026-01-01"),
  reportDate: new Date("2026-01-01"),
};

const OWNERS: Record<string, Record<string, unknown>> = {
  "ended-trial": { subscriptionStatus: "TRIAL", trialEndsAt: new Date(Date.now() - DAY) },
  "current-trial": { subscriptionStatus: "TRIAL", trialEndsAt: new Date(Date.now() + 20 * DAY) },
  "expired-never-paid": { subscriptionStatus: "EXPIRED", trialEndsAt: new Date(Date.now() - DAY) },
  "past-due-paid": { subscriptionStatus: "PAST_DUE", subscriptionId: "sub_pd" },
  "stale-active-no-sub": { subscriptionStatus: "ACTIVE", subscriptionEndsAt: new Date(Date.now() - 3 * DAY) },
  paid: { subscriptionStatus: "ACTIVE", subscriptionId: "sub_ok" },
};

beforeEach(() => {
  deliveries.rows.length = 0;
  vi.clearAllMocks();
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
  h.reportWorkspaceId = null;
  h.syncXero.mockResolvedValue({ xeroInvoiceId: "x-inv", xeroInvoiceNumber: "INV-1" });
});

describe("NIR sync — interactive integration access", () => {
  it.each(["ended-trial", "expired-never-paid"])(
    "skips a %s owner's integration without calling the provider",
    async (owner) => {
      h.owner = owner;
      const specific = await syncNIRToSpecificIntegration(owner, "xero-1", payload);
      const all = await syncNIRToAllConnectedIntegrations(owner, payload);
      expect(specific).toMatchObject({ status: "skipped", provider: "XERO" });
      expect(specific.error).toMatch(/subscription/i);
      expect(all).toEqual([expect.objectContaining({ status: "skipped" })]);
      expect(h.syncXero).not.toHaveBeenCalled();
    },
  );

  it.each(["current-trial", "paid", "past-due-paid", "stale-active-no-sub"])("still pushes a %s owner's report", async (owner) => {
    h.owner = owner;
    await expect(syncNIRToSpecificIntegration(owner, "xero-1", payload)).resolves.toMatchObject({
      status: "success",
    });
    expect(h.syncXero).toHaveBeenCalledOnce();
  });

  it("decides on the exact connection row it pushes through", async () => {
    h.owner = "paid";
    h.reportWorkspaceId = "ws-a";
    await syncNIRToSpecificIntegration("paid", "xero-1", payload);
    expect(decideIntegrationWork).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ id: "xero-1", userId: "paid", provider: "XERO", workspaceId: "ws-a" }),
    );
    expect(h.syncXero).toHaveBeenCalledWith("xero-1", payload, expect.objectContaining({ company: "org-1" }));
  });

  describe("Founding Trial binding", () => {
    beforeEach(() => {
      h.owner = "current-trial";
      h.workspace = { id: "ws-a", name: "A" };
      h.grant = {
        active: true,
        stripePriceId: COMPLIMENTARY_PRICE_ID,
        workspace: { ownerId: "current-trial", status: "READY" },
      };
    });

    it("skips a report outside the workspace the grant is bound to", async () => {
      h.reportWorkspaceId = "ws-b";
      const r = await syncNIRToSpecificIntegration("current-trial", "xero-1", payload);
      expect(r.status).toBe("skipped");
      expect(h.syncXero).not.toHaveBeenCalled();
    });

    it("pushes a report in the bound workspace", async () => {
      h.reportWorkspaceId = "ws-a";
      const r = await syncNIRToSpecificIntegration("current-trial", "xero-1", payload);
      expect(r.status).toBe("success");
    });
  });
});
