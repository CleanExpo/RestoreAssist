import { describe, it, expect, vi, beforeEach } from "vitest";

vi.mock("next-auth", () => ({ getServerSession: vi.fn() }));
vi.mock("@/lib/auth", () => ({ authOptions: {} }));
vi.mock("@/lib/prisma", () => ({
  prisma: {
    featureEntitlement: { findMany: vi.fn() },
    user: { findUnique: vi.fn().mockResolvedValue({ organizationId: "org1" }) },
    // Trial full plan (founder ruling 30/11/2026): the catalogue reads the
    // workspace owner's plan. Default: a paid (non-trial) owner, set below.
    workspace: { findUnique: vi.fn() },
  },
}));
vi.mock("@/lib/billing/technician-seats", () => ({
  technicianSeats: vi.fn(async () => ({ usage: { purchased: 2, used: 1 }, holding: null })),
}));
vi.mock("@/lib/workspace/provider-connections", () => ({
  getWorkspaceForUser: vi.fn(),
}));
// RA-8665: the rule checkout itself calls. A pack follows getWorkspaceForUser
// (as the real rule does); a seat follows `seatAnswer`, which a test can set.
const seatRule = vi.hoisted(() => ({ seatAnswer: true }));
vi.mock("@/lib/billing/addon-checkout-workspace", async () => {
  const { getWorkspaceForUser } = await import("@/lib/workspace/provider-connections");
  return {
    addonCheckoutHasWorkspace: vi.fn(async (userId: string, perSeat: boolean) =>
      perSeat ? seatRule.seatAnswer : (await getWorkspaceForUser(userId)) !== null,
    ),
  };
});
// RA-7893: "owned" is read from the business owner's workspace.
vi.mock("@/lib/entitlements", () => ({
  getEntitlementWorkspaceForUser: vi.fn(),
}));
// RA-8466: who may buy follows refuseNonOwner's owner lookup.
vi.mock("@/lib/organization-credits", () => ({
  getOrganizationOwner: vi.fn(),
}));

import { GET } from "../route";
import { technicianSeats } from "@/lib/billing/technician-seats";
import { getServerSession } from "next-auth";
import { prisma } from "@/lib/prisma";
import { getWorkspaceForUser } from "@/lib/workspace/provider-connections";
import { getEntitlementWorkspaceForUser } from "@/lib/entitlements";
import { RECURRING_ADDONS } from "@/lib/billing/addon-registry";
import { getOrganizationOwner } from "@/lib/organization-credits";
import { COMPLIMENTARY_PRICE_ID } from "@/lib/billing/founding-trial-grant";
import { addonCheckoutHasWorkspace } from "@/lib/billing/addon-checkout-workspace";
import {
  NO_BUSINESS_REASON,
  NO_WORKSPACE_REASON,
  OWNER_ONLY_REASON,
} from "@/lib/billing/addon-access";

const mockSession = getServerSession as ReturnType<typeof vi.fn>;
const mockFindMany = prisma.featureEntitlement.findMany as ReturnType<
  typeof vi.fn
>;
const mockCallerWorkspace = getWorkspaceForUser as ReturnType<typeof vi.fn>;
const mockGetWorkspace = getEntitlementWorkspaceForUser as ReturnType<
  typeof vi.fn
>;
const mockWorkspaceOwner = prisma.workspace.findUnique as ReturnType<
  typeof vi.fn
>;
/** The workspace row the trial-full-plan rule reads: READY, with its owner's plan. */
const ownerPlan = (subscriptionStatus: string, trialEndsAt: Date | null) => ({
  status: "READY",
  owner: { subscriptionStatus, trialEndsAt },
});

const req = () =>
  new Request("http://localhost/api/addons/catalog") as unknown as Parameters<
    typeof GET
  >[0];

beforeEach(() => {
  vi.clearAllMocks();
  // RA-8665: checkout sells a pack onto this workspace; most callers have one.
  mockCallerWorkspace.mockResolvedValue({ id: "ws1", name: "Workspace" });
  seatRule.seatAnswer = true;
  mockWorkspaceOwner.mockResolvedValue(ownerPlan("ACTIVE", null));
});

describe("GET /api/addons/catalog", () => {
  it("401s when unauthenticated", async () => {
    mockSession.mockResolvedValue(null);
    const res = await GET(req());
    expect(res.status).toBe(401);
  });

  it("returns every registry add-on with its real price + owned SKUs", async () => {
    mockSession.mockResolvedValue({ user: { id: "u1" } });
    mockGetWorkspace.mockResolvedValue({ id: "ws1", name: "WS" });
    mockFindMany.mockResolvedValue([{ sku: "VOICE" }]);

    const res = await GET(req());
    expect(res.status).toBe(200);
    const json = await res.json();

    // All registry add-ons are surfaced, with prices sourced from the SSOT.
    expect(json.addons).toHaveLength(Object.keys(RECURRING_ADDONS).length);
    for (const a of json.addons) {
      expect(typeof a.sku).toBe("string");
      expect(a.amount).toBeGreaterThan(0);
      expect(a.currency).toBeTruthy();
    }
    expect(json.owned).toEqual(["VOICE"]);
    // J-09: seats in use vs purchased for the caller's organisation.
    expect(json.technicianSeats).toEqual({ purchased: 2, used: 1 });

    // The entitlement query is workspace-scoped, active-only, and bounded (rule 3).
    expect(mockFindMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({ workspaceId: "ws1", active: true }),
        select: { sku: true, stripePriceId: true, stripeSubscriptionId: true },
        take: 100,
      }),
    );
  });

  it("returns owned=[] when the user has no workspace (and never queries)", async () => {
    mockSession.mockResolvedValue({ user: { id: "u1" } });
    mockGetWorkspace.mockResolvedValue(null);

    const res = await GET(req());
    const json = await res.json();
    expect(json.owned).toEqual([]);
    expect(mockFindMany).not.toHaveBeenCalled();
  });

  it("RA-7893: an invited technician sees the business owner's add-ons as owned", async () => {
    mockSession.mockResolvedValue({ user: { id: "tech-1", role: "USER" } });
    // The technician has no workspace of their own (invites create none).
    mockCallerWorkspace.mockResolvedValue(null);
    mockGetWorkspace.mockResolvedValue({ id: "ws-owner", name: "Owner" });
    mockFindMany.mockResolvedValue([{ sku: "CLIENT_COMMS" }]);

    const res = await GET(req());
    const json = await res.json();
    expect(mockGetWorkspace).toHaveBeenCalledWith("tech-1");
    expect(json.owned).toEqual(["CLIENT_COMMS"]);
    expect(mockFindMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({ workspaceId: "ws-owner" }),
      }),
    );
  });

  it("says the seats are not free once the seat count says the trial is over", async () => {
    mockSession.mockResolvedValue({ user: { id: "u1" } });
    mockGetWorkspace.mockResolvedValue({ id: "ws1" });
    mockFindMany.mockResolvedValue([]);
    mockWorkspaceOwner.mockResolvedValueOnce(ownerPlan("TRIAL", new Date(Date.now() + 86_400_000)));
    vi.mocked(prisma.user.findUnique).mockResolvedValueOnce({ organizationId: "org-1" } as never);
    vi.mocked(technicianSeats).mockResolvedValueOnce({
      usage: { purchased: 0, used: 3, unlimited: false, locked: "free_ended" },
      holding: null,
    } as never);
    const json = await (await GET(req())).json();
    expect(json.owned).toContain("BOOKKEEPING");
    expect(json.owned).not.toContain("TECHNICIAN_SEATS");
    expect(json.access.TECHNICIAN_SEATS.holding).toBe("none");
  });

  it("shows the seats paid for on another of the owner's workspaces, as checkout does", async () => {
    mockSession.mockResolvedValue({ user: { id: "u1" } });
    mockGetWorkspace.mockResolvedValue({ id: "ws-old", name: "Old" });
    mockFindMany.mockResolvedValue([{ sku: "VOICE" }]);
    vi.mocked(prisma.user.findUnique).mockResolvedValueOnce({ organizationId: "org-1" } as never);
    vi.mocked(technicianSeats).mockResolvedValueOnce({
      usage: { purchased: 2, used: 1 },
      holding: { stripePriceId: "price_x", stripeSubscriptionId: "sub_x" },
    } as never);
    const json = await (await GET(req())).json();
    expect(json.owned).toEqual(["VOICE", "TECHNICIAN_SEATS"]);
    expect(json.access.TECHNICIAN_SEATS.holding).toBe("paid");
    expect(JSON.stringify(json.technicianSeats)).toBe('{"purchased":2,"used":1}');
  });

  describe("RA-8466: per-card label and action", () => {
    const mockOwner = getOrganizationOwner as ReturnType<typeof vi.fn>;
    const mockUser = prisma.user.findUnique as ReturnType<typeof vi.fn>;
    const inTenDays = new Date(Date.now() + 10 * 24 * 60 * 60 * 1000);

    // Trial full plan (founder ruling 30/11/2026): while the trial runs every
    // pack is on, with nothing to buy. Once it has ended, packs need a plan
    // again, as before.
    it("trial owner: every working pack is included while the trial runs; once it ends, packs need a plan", async () => {
      mockSession.mockResolvedValue({ user: { id: "owner-1", role: "ADMIN" } });
      mockGetWorkspace.mockResolvedValue({ id: "ws1" });
      mockFindMany.mockResolvedValue([]);
      mockUser.mockResolvedValue({
        organizationId: "org1",
        role: "ADMIN",
        subscriptionStatus: "TRIAL",
        trialEndsAt: inTenDays,
      });
      mockWorkspaceOwner.mockResolvedValue(ownerPlan("TRIAL", inTenDays));
      mockOwner.mockResolvedValue("owner-1");

      vi.mocked(technicianSeats).mockResolvedValueOnce({
        usage: { purchased: 0, used: 1, unlimited: true },
        holding: null,
      } as never);
      const json = await (await GET(req())).json();
      expect(json).not.toHaveProperty("audience");
      expect(json).not.toHaveProperty("canManageBilling");
      // The URL floor-plan import is switched off here (its flag is unset), so
      // that pack is coming soon: not on, and not drawn as owned.
      const off = ["FLOORPLAN_UNDERLAY"];
      const working = Object.keys(RECURRING_ADDONS).filter((sku) => !off.includes(sku));
      expect(working).toHaveLength(Object.keys(RECURRING_ADDONS).length - off.length);
      expect([...json.owned].sort()).toEqual(working.sort());
      for (const sku of working) {
        expect(json.access[sku]).toMatchObject({
          label: "included",
          holding: "trial",
          action: "none",
        });
      }
      for (const sku of off) {
        expect(json.access[sku]).toMatchObject({
          label: "unavailable",
          holding: "trial",
          action: "none",
        });
      }

      const ended = new Date(Date.now() - 24 * 60 * 60 * 1000);
      mockUser.mockResolvedValue({
        organizationId: "org1",
        role: "ADMIN",
        subscriptionStatus: "TRIAL",
        trialEndsAt: ended,
      });
      mockWorkspaceOwner.mockResolvedValue(ownerPlan("TRIAL", ended));

      const after = await (await GET(req())).json();
      expect(after.owned).toEqual([]);
      expect(after.access.TECHNICIAN_SEATS).toMatchObject({
        label: "unavailable",
        action: "choose_plan",
      });
      expect(after.access.VOICE).toMatchObject({
        label: "unavailable",
        action: "choose_plan",
      });
    });

    it("Founding Trial owner: every held pack is a complimentary pilot with no button", async () => {
      vi.mocked(technicianSeats).mockResolvedValueOnce({
        usage: { purchased: 999, used: 1 },
        holding: { stripePriceId: COMPLIMENTARY_PRICE_ID, stripeSubscriptionId: null },
      } as never);
      mockSession.mockResolvedValue({ user: { id: "owner-1", role: "ADMIN" } });
      mockGetWorkspace.mockResolvedValue({ id: "ws1" });
      mockFindMany.mockResolvedValue(
        Object.keys(RECURRING_ADDONS).map((sku) => ({
          sku,
          stripePriceId: COMPLIMENTARY_PRICE_ID,
          stripeSubscriptionId: null,
        })),
      );
      mockUser.mockResolvedValue({
        organizationId: "org1",
        role: "ADMIN",
        subscriptionStatus: "TRIAL",
        trialEndsAt: inTenDays,
      });
      // The owner is on a current trial too: a held row still wins over the
      // trial-full-plan holding.
      mockWorkspaceOwner.mockResolvedValue(ownerPlan("TRIAL", inTenDays));
      mockOwner.mockResolvedValue("owner-1");

      const json = await (await GET(req())).json();
      for (const sku of Object.keys(RECURRING_ADDONS)) {
        expect(json.access[sku]).toMatchObject({
          label: "complimentary_pilot",
          action: "none",
        });
      }
    });

    it("paid-plan owner: buy on unheld packs, manage on a paid pack", async () => {
      mockSession.mockResolvedValue({ user: { id: "owner-1", role: "ADMIN" } });
      mockGetWorkspace.mockResolvedValue({ id: "ws1" });
      mockFindMany.mockResolvedValue([
        { sku: "VOICE", stripePriceId: "price_x", stripeSubscriptionId: "sub_1" },
      ]);
      mockUser.mockResolvedValue({
        organizationId: "org1",
        role: "ADMIN",
        subscriptionStatus: "ACTIVE",
        trialEndsAt: null,
      });
      mockOwner.mockResolvedValue("owner-1");

      const json = await (await GET(req())).json();
      expect(json.access.VOICE).toMatchObject({ label: "optional_paid", action: "manage" });
      expect(json.access.CLIENT_COMMS).toMatchObject({ label: "optional_paid", action: "buy" });
    });

    it("RA-8469: a caller whose user row is missing is offered no buy on any card", async () => {
      mockSession.mockResolvedValue({ user: { id: "ghost-1" } });
      mockGetWorkspace.mockResolvedValue({ id: "ws1" });
      mockFindMany.mockResolvedValue([]);
      mockUser.mockResolvedValue(null);
      mockOwner.mockResolvedValue(null);

      const res = await GET(req());
      expect(res.status).toBe(200);
      const json = await res.json();
      for (const sku of Object.keys(RECURRING_ADDONS)) {
        expect(["buy", "add_seat", "manage"]).not.toContain(json.access[sku].action);
      }
    });

    it("RA-8665: an account in no organisation and with no workspace is offered no buy, add or manage control", async () => {
      // The reviewer's case: refuseNonOwner passes someone in no organisation,
      // but checkout then finds no workspace and answers 404.
      mockSession.mockResolvedValue({ user: { id: "loner-1", role: "USER" } });
      mockGetWorkspace.mockResolvedValue(null);
      mockCallerWorkspace.mockResolvedValue(null);
      mockFindMany.mockResolvedValue([]);
      mockUser.mockResolvedValue({
        organizationId: null,
        role: "USER",
        subscriptionStatus: "ACTIVE",
        trialEndsAt: null,
      });
      mockOwner.mockResolvedValue(null);

      const json = await (await GET(req())).json();
      expect(mockCallerWorkspace).toHaveBeenCalledWith("loner-1");
      for (const sku of Object.keys(RECURRING_ADDONS)) {
        expect(["buy", "add_seat", "manage"]).not.toContain(json.access[sku].action);
      }
    });

    it("RA-8665: a USER in no organisation on a trial gets no Choose a plan link to the owner-only billing page", async () => {
      // The third review's case: the plan rule used to answer choose_plan
      // first, linking to /dashboard/subscription, which refuses role USER.
      mockSession.mockResolvedValue({ user: { id: "loner-2", role: "USER" } });
      mockGetWorkspace.mockResolvedValue(null);
      mockCallerWorkspace.mockResolvedValue(null);
      mockFindMany.mockResolvedValue([]);
      mockUser.mockResolvedValue({
        organizationId: null,
        role: "USER",
        subscriptionStatus: "TRIAL",
        trialEndsAt: new Date(Date.now() + 10 * 24 * 60 * 60 * 1000),
      });
      mockOwner.mockResolvedValue(null);

      const json = await (await GET(req())).json();
      for (const sku of Object.keys(RECURRING_ADDONS)) {
        expect(["ask_owner", "none"]).toContain(json.access[sku].action);
      }
    });

    it("RA-8665: a USER in no organisation and with no workspace is not told it manages billing", async () => {
      // The fourth review's case: no business owner over this account, so it
      // counted as the billing owner, and the home section showed the owner
      // offer while every card asked it to ask its owner.
      mockSession.mockResolvedValue({ user: { id: "loner-3", role: "USER" } });
      mockGetWorkspace.mockResolvedValue(null);
      mockCallerWorkspace.mockResolvedValue(null);
      mockFindMany.mockResolvedValue([]);
      mockUser.mockResolvedValue({
        organizationId: null,
        role: "USER",
        subscriptionStatus: "ACTIVE",
        trialEndsAt: null,
      });
      mockOwner.mockResolvedValue(null);

      const json = await (await GET(req())).json();
      expect(json).not.toHaveProperty("audience");
      for (const sku of Object.keys(RECURRING_ADDONS)) {
        expect(["ask_owner", "none"]).toContain(json.access[sku].action);
      }
    });

    it("team member: no card offers a buy, add or manage action", async () => {
      mockSession.mockResolvedValue({ user: { id: "tech-1", role: "USER" } });
      mockGetWorkspace.mockResolvedValue({ id: "ws-owner" });
      mockFindMany.mockResolvedValue([
        { sku: "VOICE", stripePriceId: "price_x", stripeSubscriptionId: "sub_1" },
      ]);
      mockUser.mockResolvedValue({
        organizationId: "org1",
        role: "USER",
        subscriptionStatus: "ACTIVE",
        trialEndsAt: null,
      });
      mockOwner.mockResolvedValue("owner-1");

      const json = await (await GET(req())).json();
      expect(json).not.toHaveProperty("audience");
      for (const sku of Object.keys(RECURRING_ADDONS)) {
        expect(["ask_owner", "none"]).toContain(json.access[sku].action);
      }
    });

    it("RA-8665: the seat card follows checkout's own workspace rule, so a seat checkout would refuse offers no Add", async () => {
      // An owner whose only workspace is SUSPENDED: checkout's rule says no seat.
      seatRule.seatAnswer = false;
      mockSession.mockResolvedValue({ user: { id: "owner-1", role: "ADMIN" } });
      mockGetWorkspace.mockResolvedValue({ id: "ws1" });
      mockFindMany.mockResolvedValue([]);
      mockUser.mockResolvedValue({
        organizationId: "org1",
        role: "ADMIN",
        subscriptionStatus: "ACTIVE",
        trialEndsAt: null,
      });
      mockOwner.mockResolvedValue("owner-1");

      const json = await (await GET(req())).json();
      expect(addonCheckoutHasWorkspace).toHaveBeenCalledWith("owner-1", true);
      expect(addonCheckoutHasWorkspace).toHaveBeenCalledWith("owner-1", false);
      expect(json.access.TECHNICIAN_SEATS).toMatchObject({
        label: "unavailable",
        action: "none",
        reason: NO_WORKSPACE_REASON,
      });
      expect(json.access.CLIENT_COMMS).toMatchObject({ action: "buy" });
    });

    it("RA-8665: an account in no business is told so, and no card sends it to a business owner", async () => {
      mockSession.mockResolvedValue({ user: { id: "loner-4", role: "USER" } });
      mockGetWorkspace.mockResolvedValue(null);
      mockCallerWorkspace.mockResolvedValue(null);
      mockFindMany.mockResolvedValue([]);
      mockUser.mockResolvedValue({
        organizationId: null,
        role: "USER",
        subscriptionStatus: "ACTIVE",
        trialEndsAt: null,
      });
      mockOwner.mockResolvedValue(null);

      const json = await (await GET(req())).json();
      expect(json).not.toHaveProperty("audience");
      expect(Object.values(json.access).map((a) => (a as { reason: string }).reason)).toContain(
        NO_BUSINESS_REASON,
      );
      for (const sku of Object.keys(RECURRING_ADDONS)) {
        expect(json.access[sku].reason).not.toBe(OWNER_ONLY_REASON);
        expect(json.access[sku].action).not.toBe("ask_owner");
      }
    });

    it("RA-8665: a stale ADMIN session in no business and with no workspace is offered nothing, intro included", async () => {
      // Round 7: the session still says ADMIN, the database says USER.
      mockSession.mockResolvedValue({ user: { id: "stale-1", role: "ADMIN" } });
      mockGetWorkspace.mockResolvedValue(null);
      mockCallerWorkspace.mockResolvedValue(null);
      seatRule.seatAnswer = false;
      mockFindMany.mockResolvedValue([]);
      mockUser.mockResolvedValue({
        organizationId: null,
        role: "USER",
        subscriptionStatus: "ACTIVE",
        trialEndsAt: null,
      });
      mockOwner.mockResolvedValue(null);

      const json = await (await GET(req())).json();
      for (const sku of Object.keys(RECURRING_ADDONS)) {
        expect(json.access[sku].action).toBe("none");
      }
      expect(json).not.toHaveProperty("audience");
    });
  });
});
