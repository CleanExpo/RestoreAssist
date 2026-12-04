/**
 * RA-8908 test world: one trial business in an in-memory stand-in for the few
 * Prisma calls the report routes make. updateMany honours the same WHERE
 * guards as the real database, so a credit can only move when they hold.
 */
type Row = Record<string, any>;

export const PLATFORM_PLACEHOLDER = "sk-ant-fake-placeholder-not-a-key";

export const world = {
  users: new Map<string, Row>(),
  reports: new Map<string, Row>(),
  failReportWrites: false,
};

export function resetWorld(owner: Row = {}) {
  world.users.clear();
  world.reports.clear();
  world.failReportWrites = false;
  world.users.set("owner-1", {
    id: "owner-1",
    name: "Taylor",
    email: "taylor@example.test",
    role: "ADMIN",
    organizationId: null,
    organization: null,
    managedById: null,
    subscriptionStatus: "TRIAL",
    subscriptionPlan: null,
    creditsRemaining: 5,
    totalCreditsUsed: 0,
    monthlyReportsUsed: 0,
    monthlyResetDate: null,
    addonReports: 0,
    lifetimeAccess: false,
    trialEndsAt: new Date("2099-01-01"),
    pricingConfig: null,
    ...owner,
  });
  world.reports.set("report-1", {
    id: "report-1",
    userId: "owner-1",
    createdAt: new Date("2026-01-01"),
    propertyPostcode: "4000",
    propertyAddress: "1 Test Street",
    reportDepthLevel: "Enhanced",
    technicianReportAnalysis: null,
    tier1Responses: null,
    tier2Responses: null,
    tier3Responses: null,
    psychrometricAssessment: null,
    scopeAreas: null,
    equipmentSelection: null,
    moistureReadings: null,
    clientSummaryCache: null,
    clientSummaryCachedAt: null,
    client: { company: "Acme", name: "Pat" },
    inspection: null,
    authorityForms: [],
  });
}

export const credits = () => world.users.get("owner-1")!.creditsRemaining;

function matches(row: Row, where: Row): boolean {
  return Object.entries(where).every(([field, rule]) => {
    const value = row[field];
    if (rule === null || typeof rule !== "object" || rule instanceof Date) {
      return value === rule;
    }
    return Object.entries(rule as Row).every(([op, bound]) => {
      if (op === "gte") return value != null && value >= bound;
      if (op === "gt") return value != null && value > (bound as any);
      if (op === "lt") return value != null && value < (bound as any);
      throw new Error(`unsupported operator ${op}`);
    });
  });
}

function apply(row: Row, data: Row) {
  for (const [field, change] of Object.entries(data)) {
    if (change && typeof change === "object" && !(change instanceof Date)) {
      if ("increment" in change) row[field] += (change as Row).increment;
      else if ("decrement" in change) row[field] -= (change as Row).decrement;
      else row[field] = change;
    } else {
      row[field] = change;
    }
  }
}

export const prismaStub: any = {
  user: {
    findUnique: async ({ where }: Row) => {
      const row = world.users.get(where.id);
      return row ? { ...row } : null;
    },
    updateMany: async ({ where, data }: Row) => {
      const rows = [...world.users.values()].filter((r) => matches(r, where));
      rows.forEach((r) => apply(r, data));
      return { count: rows.length };
    },
    update: async ({ where, data }: Row) => {
      const row = world.users.get(where.id)!;
      apply(row, data);
      return { ...row };
    },
  },
  report: {
    findUnique: async ({ where }: Row) => {
      const row = world.reports.get(where.id);
      if (!row || (where.userId && row.userId !== where.userId)) return null;
      return { ...row };
    },
    findFirst: async ({ where }: Row) => {
      const row = world.reports.get(where.id);
      if (!row || (where.userId && row.userId !== where.userId)) return null;
      return { ...row };
    },
    count: async () => world.reports.size,
    create: async ({ data }: Row) => {
      if (world.failReportWrites) throw new Error("write failed");
      const row = { id: `report-${world.reports.size + 1}`, ...data };
      world.reports.set(row.id, row);
      return { ...row };
    },
    update: async ({ where, data }: Row) => {
      if (world.failReportWrites) throw new Error("write failed");
      const row = world.reports.get(where.id)!;
      apply(row, data);
      return { ...row };
    },
  },
  inspection: { findUnique: async () => null },
  featureEntitlement: { findFirst: async () => ({ id: "founding-grant" }) },
  addonPurchase: { findMany: async () => [] },
  $transaction: async (work: (tx: any) => unknown) => work(prismaStub),
};
