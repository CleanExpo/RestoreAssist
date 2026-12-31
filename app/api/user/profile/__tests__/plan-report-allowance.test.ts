/**
 * RA-7714 review round 3 — GET /api/user/profile states the plan's monthly
 * report allowance (`planReportAllowance`) for every buyer type, from the
 * REAL stored user row.
 *
 * The Subscription and payment-success pages print this number. It used to
 * be `reportLimits.baseLimit`, which is 0 for a lifetime customer whose
 * stored row is the normal lifetime shape (lifetimeAccess true with status
 * CANCELED or null — see lib/billing/__tests__/subscription-gate.test.ts),
 * because getUserReportLimits reads subscriptionStatus and not
 * lifetimeAccess. That printed "0 inspection reports per month".
 *
 * Only the session, prisma and the trial helpers are mocked; the real
 * lib/report-limits.ts and lib/pricing.ts run.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";

const getApiSession = vi.fn();
const userFindUnique = vi.fn();
const userUpdate = vi.fn();
const addonFindMany = vi.fn();
const grantFindFirst = vi.fn();
const grantEventFindFirst = vi.fn();

vi.mock("@/lib/auth/get-api-session", () => ({
  getApiSession: (...a: unknown[]) => getApiSession(...a),
}));
vi.mock("@/lib/stripe", () => ({ stripe: {} }));
vi.mock("@/lib/trial-handling", () => ({
  getTrialStatus: vi.fn().mockResolvedValue(null),
  checkAndUpdateTrialStatus: vi.fn().mockResolvedValue(false),
}));
vi.mock("@/lib/prisma", () => ({
  prisma: {
    user: {
      findUnique: (...a: unknown[]) => userFindUnique(...a),
      update: (...a: unknown[]) => userUpdate(...a),
    },
    featureEntitlement: {
      findFirst: (...a: unknown[]) => grantFindFirst(...a),
    },
    subscriptionEvent: {
      findFirst: (...a: unknown[]) => grantEventFindFirst(...a),
    },
    addonPurchase: {
      findMany: (...a: unknown[]) => addonFindMany(...a),
    },
  },
}));

const { GET } = await import("../route");
const { COMPLIMENTARY_PRICE_ID, FOUNDING_TRIAL_GRANTED_EVENT } =
  await import("@/lib/billing/founding-trial-grant");

const FUTURE = new Date("2099-01-01T00:00:00Z");

function row(overrides: Record<string, unknown>) {
  return {
    id: "u_1",
    name: "Owner",
    email: "owner@example.com",
    image: null,
    createdAt: new Date("2026-01-01T00:00:00Z"),
    subscriptionStatus: null,
    subscriptionPlan: null,
    subscriptionId: null,
    stripeCustomerId: "cus_1",
    trialEndsAt: null,
    subscriptionEndsAt: null,
    creditsRemaining: 0,
    totalCreditsUsed: 0,
    lastBillingDate: null,
    nextBillingDate: null,
    businessName: null,
    businessAddress: null,
    businessLogo: null,
    businessABN: null,
    businessPhone: null,
    businessEmail: null,
    addonReports: 0,
    monthlyReportsUsed: 0,
    monthlyResetDate: FUTURE,
    organizationId: null,
    lifetimeAccess: false,
    twoFactorEnabled: false,
    role: "ADMIN",
    organization: null,
    ...overrides,
  };
}

/** Every findUnique for `id` returns the stored row for that id. */
function store(rows: Record<string, ReturnType<typeof row>>) {
  userFindUnique.mockImplementation(
    async (args: { where: { id: string } }) => rows[args.where.id] ?? null,
  );
}

interface EntitlementRow {
  ownerId: string;
  stripePriceId: string | null;
  active: boolean;
}
interface EventRow {
  userId: string;
  eventType: string;
}
interface Grants {
  entitlements?: EntitlementRow[];
  events?: EventRow[];
}

/**
 * Grant rows on record. The lookups apply the query's own filters and, like
 * Prisma, a filter the query leaves out matches every row, so dropping the
 * owner, marker, active or event-type condition finds a row it should not.
 */
function storeGrants({ entitlements = [], events = [] }: Grants) {
  const matches = (wanted: unknown, actual: unknown) =>
    wanted === undefined || wanted === actual;
  grantFindFirst.mockImplementation(
    async ({
      where,
    }: {
      where: {
        stripePriceId?: string;
        active?: boolean;
        workspace?: { ownerId?: string };
      };
    }) =>
      entitlements.some(
        (r) =>
          matches(where.stripePriceId, r.stripePriceId) &&
          matches(where.active, r.active) &&
          matches(where.workspace?.ownerId, r.ownerId),
      )
        ? { id: "grant" }
        : null,
  );
  grantEventFindFirst.mockImplementation(
    async ({ where }: { where: { userId?: string; eventType?: string } }) =>
      events.some(
        (r) =>
          matches(where.userId, r.userId) &&
          matches(where.eventType, r.eventType),
      )
        ? { id: "event" }
        : null,
  );
}

const complimentary = (ownerId: string): EntitlementRow => ({
  ownerId,
  stripePriceId: COMPLIMENTARY_PRICE_ID,
  active: true,
});
const granted = (userId: string): EventRow => ({
  userId,
  eventType: FOUNDING_TRIAL_GRANTED_EVENT,
});

async function profileFor(id: string) {
  getApiSession.mockResolvedValue({ user: { id } });
  const res = await GET(new NextRequest("http://localhost/api/user/profile"));
  expect(res.status).toBe(200);
  return (await res.json()).profile;
}

beforeEach(() => {
  getApiSession.mockReset();
  userFindUnique.mockReset();
  userUpdate.mockReset();
  addonFindMany.mockReset();
  grantFindFirst.mockReset().mockResolvedValue(null);
  grantEventFindFirst.mockReset().mockResolvedValue(null);
  addonFindMany.mockResolvedValue([]);
  userUpdate.mockResolvedValue({});
});

describe("GET /api/user/profile — planReportAllowance per buyer type", () => {
  it.each([
    ["CANCELED", "Monthly Plan"],
    [null, null],
  ])(
    "a lifetime customer stored as status %s / plan %s gets Lifetime and 999, never 0",
    async (status, plan) => {
      store({
        u_1: row({
          lifetimeAccess: true,
          subscriptionStatus: status,
          subscriptionPlan: plan,
        }),
      });
      const profile = await profileFor("u_1");
      expect(profile.subscriptionStatus).toBe("ACTIVE");
      expect(profile.subscriptionPlan).toBe("Lifetime");
      expect(profile.planReportAllowance).toBe(999);
    },
  );

  it("a lifetime customer written by checkout fulfillment (ACTIVE / Lifetime) gets 999", async () => {
    store({
      u_1: row({
        lifetimeAccess: true,
        subscriptionStatus: "ACTIVE",
        subscriptionPlan: "Lifetime",
      }),
    });
    expect((await profileFor("u_1")).planReportAllowance).toBe(999);
  });

  it.each([
    ["Monthly Plan", 50],
    ["Yearly Plan", 70],
  ])("an ACTIVE %s subscriber gets %i", async (plan, allowance) => {
    store({
      u_1: row({ subscriptionStatus: "ACTIVE", subscriptionPlan: plan }),
    });
    const profile = await profileFor("u_1");
    expect(profile.subscriptionPlan).toBe(plan);
    expect(profile.planReportAllowance).toBe(allowance);
    // For a non-lifetime subscriber it is the enforced base limit exactly.
    expect(profile.reportLimits.baseLimit).toBe(allowance);
  });

  it("a trial user gets no plan allowance", async () => {
    store({
      u_1: row({
        subscriptionStatus: "TRIAL",
        trialEndsAt: FUTURE,
        creditsRemaining: 50,
      }),
    });
    expect((await profileFor("u_1")).planReportAllowance).toBeNull();
  });

  it("basePlanIncluded is true for a Founding Trial and false for an ordinary trial", async () => {
    store({ u_1: row({ subscriptionStatus: "TRIAL", trialEndsAt: FUTURE }) });
    expect((await profileFor("u_1")).basePlanIncluded).toBe(false);
    storeGrants({ entitlements: [complimentary("u_1")] });
    expect((await profileFor("u_1")).basePlanIncluded).toBe(true);
    // A business paying for every add-on is known only by the grant's event.
    storeGrants({ events: [granted("u_1")] });
    expect((await profileFor("u_1")).basePlanIncluded).toBe(true);
    // A business paying for every add-on is known only by the grant's event.
    grantFindFirst.mockResolvedValue(null);
    grantEventFindFirst.mockResolvedValue({ id: "event" });
    expect((await profileFor("u_1")).basePlanIncluded).toBe(true);
    // A business paying for every add-on is known only by the grant's event.
    grantFindFirst.mockResolvedValue(null);
    grantEventFindFirst.mockResolvedValue({ id: "event" });
    expect((await profileFor("u_1")).basePlanIncluded).toBe(true);
    // A business paying for every add-on is known only by the grant's event.
    grantFindFirst.mockResolvedValue(null);
    grantEventFindFirst.mockResolvedValue({ id: "event" });
    expect((await profileFor("u_1")).basePlanIncluded).toBe(true);
  });

  it.each<[string, Grants]>([
    ["another owner's grant row", { entitlements: [complimentary("u_2")] }],
    ["another owner's grant event", { events: [granted("u_2")] }],
    [
      "its own paid add-on",
      {
        entitlements: [
          { ownerId: "u_1", stripePriceId: "price_paid", active: true },
        ],
      },
    ],
    [
      "its own inactive grant row",
      { entitlements: [{ ...complimentary("u_1"), active: false }] },
    ],
    [
      "its own unrelated billing event",
      { events: [{ userId: "u_1", eventType: "UNRELATED_EVENT" }] },
    ],
  ])(
    "basePlanIncluded stays false for an ordinary trial whose only record is %s",
    async (_label, grants) => {
      store({ u_1: row({ subscriptionStatus: "TRIAL", trialEndsAt: FUTURE }) });
      storeGrants(grants);
      expect((await profileFor("u_1")).basePlanIncluded).toBe(false);
      // Both lookups ran: false came from the filters, not a skipped check.
      expect(grantFindFirst).toHaveBeenCalledTimes(1);
      expect(grantEventFindFirst).toHaveBeenCalledTimes(1);
    },
  );

  it.each<[string, (id: string) => Grants]>([
    ["row", (id) => ({ entitlements: [complimentary(id)] })],
    ["event", (id) => ({ events: [granted(id)] })],
  ])(
    "a team member's grant %s is looked up on the owner, not the member",
    async (_label, grantsFor) => {
      store({
        tech_1: row({
          id: "tech_1",
          role: "USER",
          organizationId: "org_1",
          organization: { ownerId: "owner_1" },
        }),
        owner_1: row({
          id: "owner_1",
          subscriptionStatus: "TRIAL",
          trialEndsAt: FUTURE,
        }),
      });
      storeGrants(grantsFor("tech_1"));
      expect((await profileFor("tech_1")).basePlanIncluded).toBe(false);
      expect(grantFindFirst.mock.lastCall?.[0].where).toEqual({
        stripePriceId: COMPLIMENTARY_PRICE_ID,
        active: true,
        workspace: { ownerId: "owner_1" },
      });
      expect(grantEventFindFirst.mock.lastCall?.[0].where).toEqual({
        userId: "owner_1",
        eventType: FOUNDING_TRIAL_GRANTED_EVENT,
      });

      storeGrants(grantsFor("owner_1"));
      expect((await profileFor("tech_1")).basePlanIncluded).toBe(true);
    },
  );

  it("a cancelled non-lifetime user gets no plan allowance", async () => {
    store({
      u_1: row({ subscriptionStatus: "CANCELED", subscriptionPlan: "Monthly Plan" }),
    });
    expect((await profileFor("u_1")).planReportAllowance).toBeNull();
  });

  it("a team member gets the owner's plan: lifetime owner stored as CANCELED gives 999", async () => {
    store({
      tech_1: row({
        id: "tech_1",
        role: "USER",
        organizationId: "org_1",
        organization: { ownerId: "owner_1" },
        subscriptionStatus: null,
      }),
      owner_1: row({
        id: "owner_1",
        lifetimeAccess: true,
        subscriptionStatus: "CANCELED",
      }),
    });
    const profile = await profileFor("tech_1");
    expect(profile.subscriptionPlan).toBe("Lifetime");
    expect(profile.planReportAllowance).toBe(999);
  });

  it("a team member of a Yearly Plan owner gets 70", async () => {
    store({
      tech_1: row({
        id: "tech_1",
        role: "USER",
        organizationId: "org_1",
        organization: { ownerId: "owner_1" },
      }),
      owner_1: row({
        id: "owner_1",
        subscriptionStatus: "ACTIVE",
        subscriptionPlan: "Yearly Plan",
      }),
    });
    expect((await profileFor("tech_1")).planReportAllowance).toBe(70);
  });
});
