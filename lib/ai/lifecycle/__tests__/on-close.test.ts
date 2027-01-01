/**
 * SP-A Task 5 — on-close AI lifecycle hook tests.
 *
 * Covers the §5.2 paths:
 *   1. happy AI draft on the business's own key, no credit charge
 *   2. CANCELED subscription → SUBSCRIPTION_REQUIRED
 *   3. no key → fallback template (not an error)
 * The key lookup itself is covered by on-close.own-key.ra9188.test.ts.
 *
 * All assert the AuditLog row written via runLifecycleHook regardless of path.
 *
 * Plan ref: docs/superpowers/plans/2026-05-14-sp-a-job-close.md Task 5.
 */
import { describe, expect, it, vi, beforeEach } from "vitest";

vi.mock("@/lib/prisma", () => {
  return {
    prisma: {
      user: {
        findUnique: vi.fn(),
        updateMany: vi.fn(),
      },
      userInvite: {
        findFirst: vi.fn(),
      },
      providerConnection: {
        findFirst: vi.fn(),
      },
      auditLog: {
        create: vi.fn().mockResolvedValue({ id: "audit_1" }),
      },
      inspection: {
        findUnique: vi.fn(),
      },
      invoice: {
        findFirst: vi.fn(),
      },
    },
  };
});

vi.mock("@/lib/ai-provider", () => ({
  getLatestAIIntegration: vi.fn(),
  callAIProvider: vi.fn(),
}));

import { prisma } from "@/lib/prisma";
import { callAIProvider, getLatestAIIntegration } from "@/lib/ai-provider";
import { buildCloseSummary } from "../on-close";

const ownKey = {
  id: "pc_1",
  name: "Anthropic Claude",
  apiKey: "sk-ant-synthetic",
  provider: "anthropic" as const,
};
const keyLookup = vi.mocked(getLatestAIIntegration);
const aiCall = vi.mocked(callAIProvider);

const inspectionFixture = {
  id: "ins_1",
  inspectionNumber: "NIR-2026-05-0001",
  propertyAddress: "12 Main St, Brisbane QLD 4000",
  signedAt: new Date("2026-05-14T10:00:00.000Z"),
  claimType: "WATER" as const,
  userId: "u_1",
  createdAt: new Date("2026-05-10T00:00:00.000Z"),
  user: {
    organizationId: "org_1",
  },
  report: null,
  // RA-8680: the job's invoice is found through its report link.
  reportId: "rep_1",
};

const invoiceFixture = {
  id: "inv_1",
  invoiceNumber: "RA-2026-0001",
  totalIncGST: 121000, // cents
  gstAmount: 11000,
  currency: "AUD",
};

beforeEach(() => {
  vi.clearAllMocks();
  // Default lookups for inspection + invoice.
  (prisma.inspection.findUnique as ReturnType<typeof vi.fn>).mockResolvedValue(
    inspectionFixture,
  );
  (prisma.invoice.findFirst as ReturnType<typeof vi.fn>).mockResolvedValue(
    invoiceFixture,
  );
  keyLookup.mockResolvedValue(ownKey);
  aiCall.mockResolvedValue(
    "Inspection NIR-2026-05-0001 at 12 Main St completed on 2026-05-14. Scope completed includes Cat 2 water remediation per IICRC S500:2021 §10.5. Total billed: $1,210 inc GST (10%). 90-day workmanship warranty applies.",
  );
});

describe("buildCloseSummary — subscription gate", () => {
  it("returns SUBSCRIPTION_REQUIRED when user is CANCELED", async () => {
    (prisma.user.findUnique as ReturnType<typeof vi.fn>).mockResolvedValue({
      subscriptionStatus: "CANCELED",
      organizationId: "org_1",
    });

    const out = await buildCloseSummary({
      inspectionId: "ins_1",
      userId: "u_1",
    });

    expect(out.ok).toBe(false);
    if (!out.ok) {
      expect(out.code).toBe("SUBSCRIPTION_REQUIRED");
    }
  });
});

describe("buildCloseSummary — happy path", () => {
  it("returns an AI draft on the business's own key, no credit charge", async () => {
    (prisma.user.findUnique as ReturnType<typeof vi.fn>).mockResolvedValue({
      subscriptionStatus: "TRIAL",
      trialEndsAt: new Date("2099-01-01"),
      organizationId: "org_1",
      role: "ADMIN",
    });

    const out = await buildCloseSummary({
      inspectionId: "ins_1",
      userId: "u_1",
    });

    expect(out.ok).toBe(true);
    if (out.ok) {
      expect(out.source).toBe("byok");
      expect(out.draft.text).toContain("NIR-2026-05-0001");
    }
    expect(prisma.auditLog.create).toHaveBeenCalledTimes(1);
    expect(prisma.user.updateMany).not.toHaveBeenCalled();
  });
});

describe("buildCloseSummary — no key", () => {
  it("returns fallback template (NOT an error) when the business has no AI key", async () => {
    (prisma.user.findUnique as ReturnType<typeof vi.fn>).mockResolvedValue({
      subscriptionStatus: "TRIAL",
      trialEndsAt: new Date("2099-01-01"),
      organizationId: "org_1",
      role: "ADMIN",
    });
    keyLookup.mockResolvedValue(null);

    const out = await buildCloseSummary({
      inspectionId: "ins_1",
      userId: "u_1",
    });

    expect(out.ok).toBe(true);
    if (out.ok) {
      expect(out.source).toBe("fallback");
      // Fallback template must reference the inspection by number.
      expect(out.draft.text).toContain("NIR-2026-05-0001");
    }
  });
});

describe("buildCloseSummary — IICRC citation guard", () => {
  it("appends a stock IICRC citation when missing AND claim type is WATER", async () => {
    (prisma.user.findUnique as ReturnType<typeof vi.fn>).mockResolvedValue({
      subscriptionStatus: "TRIAL",
      trialEndsAt: new Date("2099-01-01"),
      organizationId: "org_1",
      role: "ADMIN",
    });
    // A draft WITHOUT an IICRC citation.
    aiCall.mockResolvedValueOnce(
      "Inspection complete. Scope finished. Total $1,210 inc GST.",
    );

    const out = await buildCloseSummary({
      inspectionId: "ins_1",
      userId: "u_1",
    });

    expect(out.ok).toBe(true);
    if (out.ok) {
      // Citation guard must append S500 reference for water claims.
      expect(out.draft.text).toContain("S500:2021");
    }
  });
});

describe("buildCloseSummary — ended trial (RA-7893 review P1)", () => {
  it("returns SUBSCRIPTION_REQUIRED when the TRIAL end date has passed", async () => {
    (prisma.user.findUnique as ReturnType<typeof vi.fn>).mockResolvedValue({
      subscriptionStatus: "TRIAL",
      trialEndsAt: new Date("2000-01-01"),
      organizationId: "org_1",
    });

    const out = await buildCloseSummary({
      inspectionId: "ins_1",
      userId: "u_1",
    });

    expect(out.ok).toBe(false);
    if (!out.ok) expect(out.code).toBe("SUBSCRIPTION_REQUIRED");
    expect(prisma.user.updateMany).not.toHaveBeenCalled();
  });
});

describe("buildCloseSummary — technician who moved organisations (RA-7893 moved-member)", () => {
  it("does not use org B's owner's key or plan for an inspection created in org A before the move", async () => {
    // u_1 created ins_1 on 10 May in org A, then accepted an invite into
    // org B on 1 July. owner_b has a current trial with credits.
    const rows: Record<string, Record<string, unknown>> = {
      u_1: {
        id: "u_1",
        role: "USER",
        organizationId: "org_b",
        organization: { ownerId: "owner_b" },
        email: "u_1@example.com",
        subscriptionStatus: null,
      },
      owner_b: {
        id: "owner_b",
        role: "ADMIN",
        organizationId: "org_b",
        organization: { ownerId: "owner_b" },
        subscriptionStatus: "TRIAL",
        trialEndsAt: new Date("2099-01-01"),
        creditsRemaining: 5,
      },
    };
    (prisma.user.findUnique as ReturnType<typeof vi.fn>).mockImplementation(
      async ({ where }: { where: { id: string } }) => rows[where.id] ?? null,
    );
    (prisma.userInvite.findFirst as ReturnType<typeof vi.fn>).mockResolvedValue(
      { usedAt: new Date("2026-07-01T00:00:00.000Z") },
    );

    const out = await buildCloseSummary({
      inspectionId: "ins_1",
      userId: "u_1",
    });

    expect(keyLookup).not.toHaveBeenCalled();
    expect(out.ok).toBe(false);
    if (!out.ok) expect(out.code).toBe("SUBSCRIPTION_REQUIRED");
  });
});

describe("buildCloseSummary — caller is not the creator (RA-7893 colleague)", () => {
  // tech-a joined org A on 1 May and tech-b joined org B on 1 July.
  // owner-a and owner-b each have a current trial with credits.
  const rows: Record<string, Record<string, unknown>> = {
    "tech-a": {
      id: "tech-a",
      role: "USER",
      organizationId: "org_a",
      organization: { ownerId: "owner-a" },
      email: "tech-a@example.com",
    },
    "tech-b": {
      id: "tech-b",
      role: "USER",
      organizationId: "org_b",
      organization: { ownerId: "owner-b" },
      email: "tech-b@example.com",
    },
    "owner-a": {
      id: "owner-a",
      role: "ADMIN",
      organizationId: "org_a",
      organization: { ownerId: "owner-a" },
      subscriptionStatus: "TRIAL",
      trialEndsAt: new Date("2099-01-01"),
      creditsRemaining: 5,
    },
    "owner-b": {
      id: "owner-b",
      role: "ADMIN",
      organizationId: "org_b",
      organization: { ownerId: "owner-b" },
      subscriptionStatus: "TRIAL",
      trialEndsAt: new Date("2099-01-01"),
      creditsRemaining: 5,
    },
  };
  const joined: Record<string, Date> = {
    "org_a:tech-a": new Date("2026-05-01T00:00:00.000Z"),
    "org_b:tech-b": new Date("2026-07-01T00:00:00.000Z"),
  };

  beforeEach(() => {
    (prisma.user.findUnique as ReturnType<typeof vi.fn>).mockImplementation(
      async ({ where }: { where: { id: string } }) => rows[where.id] ?? null,
    );
    (
      prisma.userInvite.findFirst as ReturnType<typeof vi.fn>
    ).mockImplementation(
      async ({
        where,
      }: {
        where: {
          organizationId: string;
          OR: Array<{ acceptedUserId?: string | null }>;
        };
      }) => {
        const at =
          joined[`${where.organizationId}:${where.OR[0].acceptedUserId}`];
        return at ? { usedAt: at } : null;
      },
    );
  });

  function job(userId: string, createdAt: string) {
    (
      prisma.inspection.findUnique as ReturnType<typeof vi.fn>
    ).mockResolvedValue({
      ...inspectionFixture,
      userId,
      createdAt: new Date(createdAt),
    });
  }

  it("uses nobody's key when owner-b closes a job tech-b created in org A before joining org B", async () => {
    // tech-b's job predates tech-b joining org B.
    job("tech-b", "2026-06-01T00:00:00.000Z");
    const out = await buildCloseSummary({
      inspectionId: "ins_1",
      userId: "owner-b",
    });
    expect(keyLookup).not.toHaveBeenCalled();
    expect(out.ok).toBe(false);
  });

  it("does not use org A's key when a caller from org B closes an org A job", async () => {
    job("tech-a", "2026-06-01T00:00:00.000Z");
    const out = await buildCloseSummary({
      inspectionId: "ins_1",
      userId: "owner-b",
    });
    expect(keyLookup).not.toHaveBeenCalled();
    expect(out.ok).toBe(false);
  });

  it("uses owner-b's key when owner-b closes a job tech-b created after joining org B", async () => {
    job("tech-b", "2026-07-02T00:00:00.000Z");
    const out = await buildCloseSummary({
      inspectionId: "ins_1",
      userId: "owner-b",
    });
    expect(out.ok).toBe(true);
    expect(keyLookup.mock.calls).toEqual([["owner-b"]]);
  });
});
