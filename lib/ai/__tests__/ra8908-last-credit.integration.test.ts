/**
 * RA-8908: two requests on the last report credit, on a real Postgres.
 *
 * Both pass the eligibility check (the barrier sits after it, in the daily
 * limit), then race for the credit. Exactly one may be handed the platform key.
 * Runs only with DATABASE_URL.
 */
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";

const barrier = vi.hoisted(() => {
  let waiting: Array<() => void> = [];
  return {
    parties: 1,
    arrive(parties: number) {
      return new Promise<void>((resolve) => {
        waiting.push(resolve);
        if (waiting.length >= parties) {
          waiting.forEach((release) => release());
          waiting = [];
        }
      });
    },
  };
});

vi.mock("@/lib/rate-limiter", () => ({
  applyRateLimit: async () => {
    await barrier.arrive(barrier.parties);
    return null;
  },
}));

import { prisma } from "@/lib/prisma";
import { takeReportAiKey } from "@/lib/ai/report-ai-key";

const request = () =>
  new NextRequest("http://localhost/api/reports", { method: "POST" });

describe.skipIf(!process.env.DATABASE_URL)("the last report credit", () => {
  const created: string[] = [];

  async function trialOwner(credits: number, trialEndsAt: Date | null) {
    const user = await prisma.user.create({
      data: {
        email: `ra8908-${Date.now()}-${created.length}@example.test`,
        role: "ADMIN",
        subscriptionStatus: "TRIAL",
        creditsRemaining: credits,
        totalCreditsUsed: 0,
        trialEndsAt,
      },
    });
    created.push(user.id);
    return user.id;
  }

  const balance = (id: string) =>
    prisma.user.findUniqueOrThrow({
      where: { id },
      select: { creditsRemaining: true, totalCreditsUsed: true },
    });

  beforeEach(() => {
    barrier.parties = 1;
    vi.stubEnv("ANTHROPIC_API_KEY", "sk-ant-fake-placeholder-not-a-key");
  });

  afterAll(async () => {
    vi.unstubAllEnvs();
    await prisma.user.deleteMany({ where: { id: { in: created } } });
    await prisma.$disconnect();
  });

  it("goes to exactly one of two concurrent requests", async () => {
    const owner = await trialOwner(1, new Date("2099-01-01"));
    barrier.parties = 2;
    let aiCalls = 0;
    const attempt = async () => {
      await takeReportAiKey(request(), owner, "report-create");
      aiCalls += 1;
    };

    const results = await Promise.allSettled([attempt(), attempt()]);

    expect(results.map((r) => r.status).sort()).toEqual([
      "fulfilled",
      "rejected",
    ]);
    const lost = results.find(
      (r): r is PromiseRejectedResult => r.status === "rejected",
    )!;
    expect(lost.reason).toMatchObject({ reason: "NO_CREDITS" });
    expect(aiCalls).toBe(1);
    expect(await balance(owner)).toEqual({
      creditsRemaining: 0,
      totalCreditsUsed: 1,
    });
  });

  it("comes back once when the call delivers nothing", async () => {
    const owner = await trialOwner(1, new Date("2099-01-01"));
    const key = await takeReportAiKey(request(), owner, "report-create");
    await key.refund();
    await key.refund();
    expect(await balance(owner)).toEqual({
      creditsRemaining: 1,
      totalCreditsUsed: 0,
    });
  });

  it("is not taken from a trial with no end date", async () => {
    const owner = await trialOwner(1, null);
    await expect(
      takeReportAiKey(request(), owner, "report-create"),
    ).rejects.toMatchObject({ reason: "NO_CREDITS" });
    expect((await balance(owner)).creditsRemaining).toBe(1);
  });
});
