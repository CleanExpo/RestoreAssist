/**
 * Trial full plan (founder ruling 30/11/2026): a business on a current trial
 * may use every external integration, with or without a Founding Trial grant.
 * The plan judged is the owner's. An ended, dateless or EXPIRED trial is
 * refused as before, and a Founding Trial keeps its workspace binding.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

type Row = {
  id: string;
  role: string;
  organizationId: string | null;
  subscriptionStatus: string | null;
  subscriptionPlan: string | null;
  subscriptionEndsAt: Date | null;
  trialEndsAt: Date | null;
  lifetimeAccess: boolean;
};

const db = vi.hoisted(() => ({
  users: {} as Record<string, Row>,
  grant: null as null | {
    active: boolean;
    stripePriceId: string;
    workspace: { ownerId: string; status: string };
  },
}));

vi.mock("@/lib/integrations/dev-mode", () => ({ isIntegrationDevMode: () => false }));
vi.mock("@/lib/prisma", () => ({
  prisma: {
    user: {
      findUnique: async ({ where }: { where: { id: string } }) => {
        const u = db.users[where.id];
        if (!u) return null;
        return { ...u, organization: u.organizationId ? { ownerId: "owner-a" } : null };
      },
    },
    workspace: {
      findFirst: async ({ where }: { where: { ownerId: string; status: string } }) =>
        where.ownerId === "owner-a" && where.status === "READY" ? { id: "ws-a", name: "A" } : null,
    },
    workspaceMember: { findFirst: async () => null },
    featureEntitlement: {
      findUnique: async ({
        where,
      }: {
        where: { workspaceId_sku: { workspaceId: string; sku: string } };
      }) =>
        where.workspaceId_sku.workspaceId === "ws-a" && where.workspaceId_sku.sku === "BOOKKEEPING"
          ? db.grant
          : null,
    },
  },
}));

import { checkIntegrationAccess } from "../subscription-guard";

const FUTURE = new Date(Date.now() + 20 * 24 * 60 * 60 * 1000);
const PAST = new Date(Date.now() - 24 * 60 * 60 * 1000);

function row(over: Partial<Row> & { id: string }): Row {
  return {
    role: "USER",
    organizationId: "org-a",
    subscriptionStatus: null,
    subscriptionPlan: null,
    subscriptionEndsAt: null,
    trialEndsAt: null,
    lifetimeAccess: false,
    ...over,
  };
}

beforeEach(() => {
  db.grant = null;
  db.users = {
    "owner-a": row({
      id: "owner-a",
      role: "ADMIN",
      subscriptionStatus: "TRIAL",
      trialEndsAt: FUTURE,
    }),
    "tech-a": row({ id: "tech-a" }),
  };
});

describe("integrations on a current trial", () => {
  it.each(["xero", "quickbooks", "myob", "ascora", "servicem8"])(
    "allows %s with no Founding Trial grant",
    async (provider) => {
      const res = await checkIntegrationAccess("owner-a", provider);
      expect(res.isAllowed).toBe(true);
      expect(res.subscriptionStatus).toBe("TRIAL");
    },
  );

  it("allows an invited technician through the owner's trial", async () => {
    expect((await checkIntegrationAccess("tech-a", "xero")).isAllowed).toBe(true);
  });

  it("does not bind a connection to a workspace without a Founding Trial grant", async () => {
    const res = await checkIntegrationAccess("owner-a", "xero");
    expect(res.foundingTrialWorkspaceId).toBeUndefined();
  });

  it("keeps the Founding Trial's workspace binding", async () => {
    db.grant = {
      active: true,
      stripePriceId: "complimentary:founding-trial",
      workspace: { ownerId: "owner-a", status: "READY" },
    };
    const res = await checkIntegrationAccess("owner-a", "xero");
    expect(res.foundingTrialWorkspaceId).toBe("ws-a");
  });

  it("is not refused by a stale subscription end date while the trial runs", async () => {
    db.users["owner-a"].subscriptionEndsAt = PAST;
    expect((await checkIntegrationAccess("owner-a", "xero")).isAllowed).toBe(true);
  });
});

describe.each([
  ["a TRIAL past its end date", { subscriptionStatus: "TRIAL", trialEndsAt: PAST }],
  ["a TRIAL with no end date", { subscriptionStatus: "TRIAL", trialEndsAt: null }],
  ["EXPIRED", { subscriptionStatus: "EXPIRED", trialEndsAt: PAST }],
])("integrations for %s", (_name, plan) => {
  it("are still refused", async () => {
    Object.assign(db.users["owner-a"], plan);
    expect((await checkIntegrationAccess("owner-a", "xero")).isAllowed).toBe(false);
    expect((await checkIntegrationAccess("tech-a", "ascora")).isAllowed).toBe(false);
  });
});
