/**
 * Trial full plan (founder ruling 30/11/2026): every business on a current free
 * trial has every add-on and unlimited technician seats until its trial ends.
 * The plan judged is the business OWNER's. An ended, dateless, EXPIRED,
 * CANCELED or PAST_DUE plan gets nothing extra.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/lib/prisma", () => ({
  prisma: {
    featureEntitlement: { findUnique: vi.fn() },
    user: { findUnique: vi.fn() },
    workspace: { findFirst: vi.fn(), findUnique: vi.fn() },
  },
}));

import { prisma } from "@/lib/prisma";
import { hasTrialFullPlan } from "../trial-full-plan";
import { requireAddon, requireAddonForWorkspace } from "@/lib/entitlements/require-addon";
import { ADDON_SKUS } from "@/lib/entitlements/types";
import {
  COMING_SOON_REASON,
  TRIAL_FULL_PLAN_REASON,
  addonAccess,
  offerInContext,
  type AddonViewer,
} from "../addon-access";
import {
  TRIAL_SEAT_PRICE_ID,
  assertTechnicianSeatAvailable,
  isTrialSeatLocked,
  technicianSeatUsage,
} from "../technician-seats";

const DAY = 24 * 60 * 60 * 1000;
const NOW = new Date("2026-11-30T00:00:00Z").getTime();
const at = (days: number) => new Date(NOW + days * DAY);

const trial = (endsInDays: number) => ({
  subscriptionStatus: "TRIAL",
  trialEndsAt: at(endsInDays),
});

const REFUSED_PLANS: Array<[string, { subscriptionStatus: string | null; trialEndsAt: Date | null }]> = [
  ["a TRIAL past its end date (not yet swept)", trial(-1)],
  ["a TRIAL with no end date", { subscriptionStatus: "TRIAL", trialEndsAt: null }],
  ["EXPIRED", { subscriptionStatus: "EXPIRED", trialEndsAt: at(-3) }],
  ["CANCELED", { subscriptionStatus: "CANCELED", trialEndsAt: at(30) }],
  ["PAST_DUE", { subscriptionStatus: "PAST_DUE", trialEndsAt: at(30) }],
  ["no plan at all", { subscriptionStatus: null, trialEndsAt: null }],
];

beforeEach(() => {
  vi.clearAllMocks();
  vi.useFakeTimers();
  vi.setSystemTime(NOW);
});

describe("hasTrialFullPlan", () => {
  it("is true for a TRIAL whose end date has not passed", () => {
    expect(hasTrialFullPlan(trial(10))).toBe(true);
  });
  it.each(REFUSED_PLANS)("is false for %s", (_name, plan) => {
    expect(hasTrialFullPlan(plan)).toBe(false);
  });
  it("is false for a missing owner", () => {
    expect(hasTrialFullPlan(null)).toBe(false);
  });
});

describe("the add-on gate", () => {
  const findEntitlement = prisma.featureEntitlement.findUnique as ReturnType<typeof vi.fn>;
  const findWorkspace = prisma.workspace.findUnique as ReturnType<typeof vi.fn>;

  it.each(ADDON_SKUS.map((s) => [s]))(
    "allows %s with no entitlement row while the owner is on a current trial",
    async (sku) => {
      findEntitlement.mockResolvedValue(null);
      findWorkspace.mockResolvedValue({ status: "READY", owner: trial(20) });
      const gate = await requireAddonForWorkspace("ws_1", sku);
      expect(gate.allowed).toBe(true);
    },
  );

  it.each(REFUSED_PLANS)("still refuses when the owner has %s", async (_name, plan) => {
    findEntitlement.mockResolvedValue(null);
    findWorkspace.mockResolvedValue({ status: "READY", owner: plan });
    const gate = await requireAddonForWorkspace("ws_1", "PAYMENTS");
    expect(gate.allowed).toBe(false);
    if (!gate.allowed) expect(gate.response.status).toBe(402);
  });

  it("still refuses a cancelled (inactive) add-on once the trial has ended", async () => {
    findEntitlement.mockResolvedValue({ id: "fe", active: false });
    findWorkspace.mockResolvedValue({ status: "READY", owner: trial(-1) });
    expect((await requireAddonForWorkspace("ws_1", "VOICE")).allowed).toBe(false);
  });

  it("refuses a workspace that is not READY even on a current trial", async () => {
    findEntitlement.mockResolvedValue(null);
    findWorkspace.mockResolvedValue({ status: "PROVISIONING", owner: trial(20) });
    expect((await requireAddonForWorkspace("ws_1", "VOICE")).allowed).toBe(false);
  });

  it("lets an invited technician use a pack through the trialling owner's workspace", async () => {
    // getOrganizationOwner: the caller is a technician in the owner's business.
    (prisma.user.findUnique as ReturnType<typeof vi.fn>).mockResolvedValue({
      role: "USER",
      organizationId: "org_1",
      organization: { ownerId: "owner_1" },
    });
    (prisma.workspace.findFirst as ReturnType<typeof vi.fn>).mockResolvedValue({
      id: "ws_owner",
      name: "Owner workspace",
    });
    findEntitlement.mockResolvedValue(null);
    findWorkspace.mockResolvedValue({ status: "READY", owner: trial(20) });
    const gate = await requireAddon("tech_1", "AI_COPILOT");
    expect(gate.allowed).toBe(true);
    expect(findWorkspace.mock.calls[0][0]).toMatchObject({ where: { id: "ws_owner" } });
  });
});

describe("the add-on card verdict", () => {
  const owner: AddonViewer = {
    isBillingOwner: true,
    inOrganisation: true,
    role: "ADMIN",
    subscriptionStatus: "TRIAL",
    trialEndsAt: at(20),
    hasWorkspace: { pack: true, seat: true },
    canOpenBillingPages: true,
  };

  it("shows a pack held through the trial as included, with nothing to buy", () => {
    const v = addonAccess({ perSeat: false, holding: "trial", viewer: owner });
    expect(v).toMatchObject({ label: "included", action: "none", reason: TRIAL_FULL_PLAN_REASON });
    expect(offerInContext(v)).toBe(false);
  });

  it("tells a trial holder a switched-off pack is coming soon, not that it is on", () => {
    const v = addonAccess({ perSeat: false, holding: "trial", viewer: owner, featureLive: false });
    expect(v).toMatchObject({ label: "unavailable", action: "none", reason: COMING_SOON_REASON });
    expect(offerInContext(v)).toBe(false);
  });

  it("shows the same to a technician, who has nothing to ask the owner for", () => {
    const v = addonAccess({
      perSeat: false,
      holding: "trial",
      viewer: { ...owner, isBillingOwner: false, role: "USER", subscriptionStatus: null },
    });
    expect(v).toMatchObject({ label: "included", action: "none" });
  });
});

type Row = { active: boolean; seats: number | null; stripePriceId: string | null } | null;

function seatDb(state: {
  owner: { subscriptionStatus: string; trialEndsAt: Date | null; createdAt: Date };
  row?: Row;
  members?: number;
}) {
  const db = {
    state,
    $queryRaw: vi.fn(async () => []),
    organization: { findUnique: vi.fn(async () => ({ ownerId: "owner" })) },
    workspace: { findFirst: vi.fn(async () => ({ id: "ws" })) },
    user: {
      findUnique: vi.fn(async () => state.owner),
      count: vi.fn(async () => state.members ?? 0),
    },
    foundingTrialEnrolment: { findFirst: vi.fn(async () => null) },
    userInvite: { count: vi.fn(async () => 0) },
    featureEntitlement: {
      findUnique: vi.fn(async () => state.row ?? null),
      upsert: vi.fn(async ({ create }: { create: Row }) => {
        state.row = state.row ?? create;
        return state.row;
      }),
    },
  };
  return db as typeof db & never;
}

// A 60-day trial (within a Founding Trial's 90 days) seen on day 30: past the old
// 15-day free-seat window, still inside the trial.
const longTrialDay30 = {
  subscriptionStatus: "TRIAL",
  trialEndsAt: at(30),
  createdAt: at(-30),
};

describe("technician seats on a trial", () => {
  it("are unlimited: a sixth technician fits with no seats bought", async () => {
    const db = seatDb({ owner: longTrialDay30, members: 5 });
    await expect(assertTechnicianSeatAvailable(db, "org")).resolves.toBeUndefined();
    const usage = await technicianSeatUsage(db, "org");
    expect(usage.unlimited).toBe(true);
  });

  it("still stamp the trial-seat marker, so the business can lock after the trial", async () => {
    const db = seatDb({ owner: longTrialDay30, members: 5 });
    await assertTechnicianSeatAvailable(db, "org");
    expect(db.state.row).toMatchObject({ stripePriceId: TRIAL_SEAT_PRICE_ID, active: false });
  });

  it("are unlimited even when the business bought two seats during the trial", async () => {
    const db = seatDb({
      owner: longTrialDay30,
      members: 4,
      row: { active: true, seats: 2, stripePriceId: "price_x" },
    });
    await expect(assertTechnicianSeatAvailable(db, "org")).resolves.toBeUndefined();
  });

  it("do not lock technicians while the trial runs, even past day 15", async () => {
    const db = seatDb({
      owner: longTrialDay30,
      members: 3,
      row: { active: false, seats: 0, stripePriceId: TRIAL_SEAT_PRICE_ID },
    });
    expect(await isTrialSeatLocked(db, "org")).toBe(false);
  });

  it("lock once the trial has ended and nothing was bought", async () => {
    const db = seatDb({
      owner: { subscriptionStatus: "TRIAL", trialEndsAt: at(-1), createdAt: at(-61) },
      members: 3,
      row: { active: false, seats: 0, stripePriceId: TRIAL_SEAT_PRICE_ID },
    });
    expect(await isTrialSeatLocked(db, "org")).toBe(true);
    expect((await technicianSeatUsage(db, "org")).unlimited).toBe(false);
  });

  it("are not unlimited for an EXPIRED business", async () => {
    const db = seatDb({
      owner: { subscriptionStatus: "EXPIRED", trialEndsAt: at(-5), createdAt: at(-40) },
      members: 0,
    });
    expect((await technicianSeatUsage(db, "org")).unlimited).toBe(false);
  });
});
