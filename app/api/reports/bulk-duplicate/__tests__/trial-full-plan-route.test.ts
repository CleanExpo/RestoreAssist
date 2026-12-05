/**
 * Trial full plan (D-030) — bulk duplicate refunds exactly what it charged.
 *
 * A current trial holding 2 credits duplicates 3 reports: the reservation
 * charges the 2 credits that remain. When the create transaction fails, the
 * route refunds exactly those 2, leaving the balance where it started.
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
});

describe("bulk duplicate on a current trial short of credits", () => {
  it("charges the 2 credits held, then refunds exactly 2 when the create fails", async () => {
    const res = await POST(request());
    expect(res.status).toBe(500);
    expect(prisma.user.update).toHaveBeenCalledTimes(1);
    expect(prisma.user.update).toHaveBeenCalledWith(
      expect.objectContaining({
        data: {
          creditsRemaining: { increment: 2 },
          totalCreditsUsed: { decrement: 2 },
        },
      }),
    );
    expect(owner).toMatchObject({ creditsRemaining: 2, totalCreditsUsed: 0 });
  });
});
