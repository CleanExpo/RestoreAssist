/**
 * Trial full plan (D-030): hasTrialFullPlan in lib/billing/trial-full-plan.ts
 * is the one owner of "is this business on its current trial?". The
 * integrations guard's Founding Trial branch must ask it rather than carry its
 * own copy of the rule, so a change to the rule reaches every surface at once.
 *
 * Here the owner of the rule answers "no" for an owner whose row still reads as
 * a current TRIAL with a current Founding Trial grant. If the guard asks the
 * owner of the rule, the bookkeeping provider is refused; a private copy of
 * the rule would let it through.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

const hasTrialFullPlan = vi.hoisted(() => vi.fn(() => false));

vi.mock("@/lib/billing/trial-full-plan", () => ({ hasTrialFullPlan }));
vi.mock("@/lib/integrations/dev-mode", () => ({ isIntegrationDevMode: () => false }));
vi.mock("@/lib/prisma", () => ({
  prisma: {
    user: {
      findUnique: async () => ({
        id: "owner-a",
        role: "ADMIN",
        organization: null,
        subscriptionStatus: "TRIAL",
        subscriptionPlan: null,
        subscriptionEndsAt: null,
        trialEndsAt: new Date(Date.now() + 20 * 24 * 60 * 60 * 1000),
        lifetimeAccess: false,
      }),
    },
    workspace: {
      findFirst: async () => ({ id: "ws-a", name: "A" }),
    },
    workspaceMember: { findFirst: async () => null },
    featureEntitlement: {
      findUnique: async () => ({
        active: true,
        stripePriceId: "complimentary:founding-trial",
        workspace: { ownerId: "owner-a", status: "READY" },
      }),
    },
  },
}));

import { checkIntegrationAccess } from "../subscription-guard";

beforeEach(() => {
  hasTrialFullPlan.mockClear();
});

describe("the Founding Trial branch of the integrations guard", () => {
  it("asks the one owner of the trial rule, and is refused when it says no", async () => {
    const res = await checkIntegrationAccess("owner-a", "xero");
    expect(hasTrialFullPlan).toHaveBeenCalled();
    expect(res.isAllowed).toBe(false);
    expect(res.foundingTrialWorkspaceId).toBeUndefined();
  });
});
