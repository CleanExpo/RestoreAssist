/**
 * Founder ruling R9, Phill McGurk, 21/12/2026: reports created by an
 * integration import count toward the paid plan's monthly allowance. At the
 * allowance the import stops and says so: every job that was not imported is
 * listed with the reason, and the response carries the upgrade / top-up path.
 * No job is lost silently.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";

const getServerSession = vi.fn();
const checkIntegrationAccess = vi.fn();
const integrationFindFirst = vi.fn();
const externalJobFindMany = vi.fn();
const reportCreate = vi.fn();
const reportFindFirst = vi.fn();
const externalJobUpdate = vi.fn();
const deductCreditsAndTrackUsage = vi.fn();
const refundCreditsAndTrackUsage = vi.fn(async () => ({ refunded: true }));

vi.mock("next-auth", () => ({
  getServerSession: (...args: unknown[]) => getServerSession(...args),
}));
vi.mock("@/lib/auth", () => ({ authOptions: {} }));
vi.mock("@/lib/analytics/first-report-saved", () => ({
  recordFirstReportSaved: vi.fn(async () => undefined),
}));
vi.mock("@/lib/report-limits", async (importOriginal) => {
  const real = await importOriginal<typeof import("@/lib/report-limits")>();
  return {
    ...real,
    deductCreditsAndTrackUsage: (...a: unknown[]) => deductCreditsAndTrackUsage(...a),
    refundCreditsAndTrackUsage: (...a: unknown[]) => refundCreditsAndTrackUsage(...(a as [])),
    // A paid account at its allowance.
    reportLimitRefusalFor: vi.fn(async () =>
      (real as unknown as { monthlyReportLimitRefusal: () => unknown }).monthlyReportLimitRefusal(),
    ),
  };
});
vi.mock("@/lib/services/integrations/select-oauth", () => ({
  selectOAuthIntegration: vi.fn(async () => ({
    ok: true,
    data: { id: "integration_1", workspaceId: null },
  })),
}));
vi.mock("@/lib/integrations/subscription-guard", () => ({
  checkIntegrationAccess: (...args: unknown[]) => checkIntegrationAccess(...args),
  createSubscriptionRequiredResponse: (result: unknown) => ({ error: "Subscription required", result }),
}));
vi.mock("@/lib/prisma", () => ({
  prisma: {
    integration: { findFirst: (...a: unknown[]) => integrationFindFirst(...a) },
    externalJob: {
      findMany: (...a: unknown[]) => externalJobFindMany(...a),
      update: (...a: unknown[]) => externalJobUpdate(...a),
    },
    externalClient: { findFirst: vi.fn(async () => null) },
    client: { findFirst: vi.fn(async () => null) },
    report: {
      create: (...a: unknown[]) => reportCreate(...a),
      findFirst: (...a: unknown[]) => reportFindFirst(...a),
    },
  },
}));

import { POST } from "../route";

const job = (n: number) => ({
  id: `job_${n}`,
  externalId: `xero-job-${n}`,
  title: "Synthetic job",
  status: null,
  clientExternalId: null,
  address: null,
  description: null,
});
const post = (jobIds: string[]) =>
  POST(
    new NextRequest("http://localhost/api/integrations/oauth/xero/jobs", {
      method: "POST",
      body: JSON.stringify({ jobIds }),
    }),
    { params: Promise.resolve({ provider: "xero" }) },
  );

beforeEach(() => {
  vi.clearAllMocks();
  getServerSession.mockResolvedValue({ user: { id: "user_1" } });
  checkIntegrationAccess.mockResolvedValue({ isAllowed: true });
  integrationFindFirst.mockResolvedValue({ id: "integration_1" });
  reportFindFirst.mockResolvedValue(null);
  let n = 0;
  reportCreate.mockImplementation(async () => ({ id: `report_${++n}` }));
  externalJobUpdate.mockResolvedValue({});
});

describe("R9 — an import counts toward the paid allowance and stops at it", () => {
  it("charges the full allowance (not trial-only) once per report created", async () => {
    deductCreditsAndTrackUsage.mockResolvedValue({ charged: true, counter: "monthly" });
    externalJobFindMany.mockResolvedValue([job(1), job(2)]);
    const res = await post(["xero-job-1", "xero-job-2"]);
    expect(res.status).toBe(200);
    expect(deductCreditsAndTrackUsage).toHaveBeenCalledTimes(2);
    expect(deductCreditsAndTrackUsage).toHaveBeenCalledWith("user_1");
  });

  it("at the allowance: imports what fits, lists every job not imported, and gives the top-up path", async () => {
    deductCreditsAndTrackUsage
      .mockResolvedValueOnce({ charged: true, counter: "monthly" })
      .mockResolvedValueOnce({ charged: true, counter: "monthly" })
      .mockRejectedValue(new Error("INSUFFICIENT_CREDITS"));
    externalJobFindMany.mockResolvedValue([1, 2, 3, 4, 5].map(job));

    const res = await post([1, 2, 3, 4, 5].map((n) => `xero-job-${n}`));
    const body = await res.json();

    expect(res.status).toBe(200);
    expect(body.imported).toBe(2);
    expect(body.failed).toBe(3);
    expect(reportCreate).toHaveBeenCalledTimes(2);
    expect(body.errors.map((e: { id: string }) => e.id)).toEqual([
      "xero-job-3",
      "xero-job-4",
      "xero-job-5",
    ]);
    for (const e of body.errors) expect(e.error).toMatch(/Monthly report limit reached/);
    expect(body.limitReached).toMatchObject({
      code: "MONTHLY_REPORT_LIMIT",
      payRoute: expect.stringMatching(/^\//),
    });
    expect(body.upgradeRequired).toBe(true);
    expect(body.message).toMatch(/3 could not be imported/);
  });

  it("at the allowance before the first job: 402 with the message and path, nothing created", async () => {
    deductCreditsAndTrackUsage.mockRejectedValue(new Error("INSUFFICIENT_CREDITS"));
    externalJobFindMany.mockResolvedValue([job(1), job(2)]);
    const res = await post(["xero-job-1", "xero-job-2"]);
    const body = await res.json();
    expect(res.status).toBe(402);
    expect(reportCreate).not.toHaveBeenCalled();
    expect(body.imported).toBe(0);
    expect(body.errors).toHaveLength(2);
    expect(body.limitReached.code).toBe("MONTHLY_REPORT_LIMIT");
  });
});
