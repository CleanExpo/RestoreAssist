/**
 * Bulk duplicate on a trial. Founder ruling R6 (21/12/2026) overrules the
 * trial full plan (D-030) here: a current trial holding 2 credits that asks to
 * duplicate 3 reports is refused before anything is charged or created. A job
 * the balance covers is charged in full and, when the create transaction
 * fails, refunded in full.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

const NOW = new Date("2026-11-30T00:00:00Z").getTime();
const TRIAL_ENDS = new Date(NOW + 20 * 24 * 60 * 60 * 1000);

const { owner, reports } = vi.hoisted(() => ({
  owner: {
    creditsRemaining: 2,
    totalCreditsUsed: 0,
    subscriptionStatus: "TRIAL",
    trialEndsAt: null as Date | null,
  },
  reports: [{ id: "r1" }, { id: "r2" }, { id: "r3" }],
}));

vi.mock("next-auth", () => ({
  getServerSession: vi.fn(async () => ({ user: { id: "owner-1" } })),
}));
vi.mock("@/lib/auth", () => ({ authOptions: {} }));
vi.mock("@/lib/report-limits", () => ({
  canCreateBulkReports: vi.fn(async () => ({ allowed: true })),
}));
vi.mock("@/lib/organization-credits", () => ({
  getOrganizationOwner: vi.fn(async () => null),
  getEffectiveSubscription: vi.fn(async () => ({ ...owner })),
}));
vi.mock("@/lib/prisma", () => ({
  prisma: {
    user: {
      updateMany: vi.fn(
        async (args: {
          where: { creditsRemaining?: number | { gte: number } };
          data: {
            creditsRemaining: { decrement: number };
            totalCreditsUsed: { increment: number };
          };
        }) => {
          const guard = args.where.creditsRemaining;
          if (typeof guard === "number" && owner.creditsRemaining !== guard) {
            return { count: 0 };
          }
          if (typeof guard === "object" && owner.creditsRemaining < guard.gte) {
            return { count: 0 };
          }
          owner.creditsRemaining -= args.data.creditsRemaining.decrement;
          owner.totalCreditsUsed += args.data.totalCreditsUsed.increment;
          return { count: 1 };
        },
      ),
      findUnique: vi.fn(async () => ({ ...owner })),
      update: vi.fn(
        async (args: {
          data: {
            creditsRemaining: { increment: number };
            totalCreditsUsed: { decrement: number };
          };
        }) => {
          owner.creditsRemaining += args.data.creditsRemaining.increment;
          owner.totalCreditsUsed -= args.data.totalCreditsUsed.decrement;
          return { ...owner };
        },
      ),
    },
    report: {
      findMany: vi.fn(async () => reports),
      create: vi.fn(async () => ({ id: "new" })),
    },
    $transaction: vi.fn(async () => {
      throw new Error("create failed");
    }),
  },
}));

import { POST } from "@/app/api/reports/bulk-duplicate/route";
import { prisma } from "@/lib/prisma";

function request() {
  return new Request("http://localhost/api/reports/bulk-duplicate", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ ids: ["r1", "r2", "r3"] }),
  }) as never;
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(NOW);
  owner.creditsRemaining = 2;
  owner.totalCreditsUsed = 0;
  owner.trialEndsAt = TRIAL_ENDS;
  vi.mocked(prisma.user.update).mockClear();
  vi.mocked(prisma.$transaction).mockClear();
});

describe("bulk duplicate on a current trial short of credits (R6)", () => {
  it("is refused, charges nothing and creates nothing", async () => {
    const res = await POST(request());
    expect(res.status).toBe(403);
    expect(prisma.$transaction).not.toHaveBeenCalled();
    expect(prisma.user.update).not.toHaveBeenCalled();
    expect(owner).toMatchObject({ creditsRemaining: 2, totalCreditsUsed: 0 });
  });
});

describe("bulk duplicate on a current trial the balance covers", () => {
  it("charges 3, then refunds exactly 3 when the create fails", async () => {
    owner.creditsRemaining = 3;
    const res = await POST(request());
    expect(res.status).toBe(500);
    expect(prisma.user.update).toHaveBeenCalledTimes(1);
    expect(prisma.user.update).toHaveBeenCalledWith(
      expect.objectContaining({
        data: {
          creditsRemaining: { increment: 3 },
          totalCreditsUsed: { decrement: 3 },
        },
      }),
    );
    expect(owner).toMatchObject({ creditsRemaining: 3, totalCreditsUsed: 0 });
  });
});
