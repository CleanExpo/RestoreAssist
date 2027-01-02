/**
 * RA-6974 item 2 — /api/cron/retry-failed-webhooks wiring.
 *
 * retryFailedEvents had zero callers, so a FAILED webhook event (e.g. a
 * Xero event marked FAILED by processXeroWebhookBatch on first error) was
 * never retried. This cron mirrors the repo's existing cron pattern
 * (verifyCronAuth + runCronJob, see /api/cron/prune-webhook-events) to
 * drain FAILED events back to PENDING on a schedule.
 *
 * Covers:
 *   - Rejects requests without a valid CRON_SECRET bearer token.
 *   - Calls retryFailedEvents via runCronJob on an authorised request.
 */

import { beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";

const retryFailedEvents = vi.fn();
const cronJobRunFindFirst = vi.fn();
const cronJobRunCreate = vi.fn();
const cronJobRunUpdate = vi.fn();
const resendUnsentEndedNotices = vi.fn();
const resendUnsentReceipts = vi.fn();

// RA-8705: the job also re-sends unsent "plan ended" emails. What it sends is
// tested with the notices, app/api/webhooks/stripe/__tests__.
vi.mock("@/lib/billing/subscription-notice", () => ({
  resendUnsentEndedNotices: () => resendUnsentEndedNotices(),
}));
vi.mock("@/lib/billing/subscription-receipt", () => ({
  resendUnsentReceipts: () => resendUnsentReceipts(),
}));
vi.mock("@/lib/jobs/webhook-queue", () => ({
  retryFailedEvents: (...args: unknown[]) => retryFailedEvents(...args),
}));
vi.mock("@/lib/prisma", () => ({
  prisma: {
    cronJobRun: {
      findFirst: (...a: unknown[]) => cronJobRunFindFirst(...a),
      create: (...a: unknown[]) => cronJobRunCreate(...a),
      update: (...a: unknown[]) => cronJobRunUpdate(...a),
    },
    // RA-7774: runCronJob claims a run in a transaction under an advisory lock.
    $executeRaw: async () => 0,
    $transaction(claim: (tx: unknown) => unknown) {
      return claim(this);
    },
  },
}));

import { GET } from "../route";

const SECRET = "test-cron-secret";

function requestWithAuth(bearer?: string) {
  const headers: Record<string, string> = {};
  if (bearer !== undefined) headers["authorization"] = bearer;
  return new NextRequest("http://localhost/api/cron/retry-failed-webhooks", {
    method: "GET",
    headers,
  });
}

beforeEach(() => {
  retryFailedEvents.mockReset();
  cronJobRunFindFirst.mockReset();
  cronJobRunCreate.mockReset();
  cronJobRunUpdate.mockReset();
  process.env.CRON_SECRET = SECRET;

  retryFailedEvents.mockResolvedValue(2);
  resendUnsentEndedNotices.mockReset();
  resendUnsentEndedNotices.mockResolvedValue(1);
  resendUnsentReceipts.mockReset();
  resendUnsentReceipts.mockResolvedValue(4);
  cronJobRunFindFirst.mockResolvedValue(null);
  cronJobRunCreate.mockResolvedValue({ id: "run_1" });
  cronJobRunUpdate.mockResolvedValue({});
});

describe("GET /api/cron/retry-failed-webhooks", () => {
  it("rejects a request with no Authorization header", async () => {
    const response = await GET(requestWithAuth());

    expect(response.status).toBe(401);
    expect(retryFailedEvents).not.toHaveBeenCalled();
  });

  it("rejects a request with the wrong bearer token", async () => {
    const response = await GET(requestWithAuth("Bearer wrong-secret"));

    expect(response.status).toBe(401);
    expect(retryFailedEvents).not.toHaveBeenCalled();
  });

  it("calls retryFailedEvents on an authorised request", async () => {
    const response = await GET(requestWithAuth(`Bearer ${SECRET}`));
    const body = await response.json();

    expect(response.status).toBe(200);
    expect(retryFailedEvents).toHaveBeenCalledTimes(1);
    expect(resendUnsentEndedNotices).toHaveBeenCalledTimes(1);
    expect(resendUnsentReceipts).toHaveBeenCalledTimes(1);
    expect(body.itemsProcessed).toBe(7);
    expect(body.status).toBe("completed");
  });

  it.each([
    ["webhook retries", retryFailedEvents],
    ["plan-ended emails", resendUnsentEndedNotices],
    ["receipts", resendUnsentReceipts],
  ])("runs the others when the %s fail, and reports the failure", async (_what, part) => {
    part.mockRejectedValue(new Error("database connection lost"));
    await expect(GET(requestWithAuth(`Bearer ${SECRET}`))).rejects.toThrow("failed");
    for (const each of [retryFailedEvents, resendUnsentEndedNotices, resendUnsentReceipts]) {
      expect(each).toHaveBeenCalledTimes(1);
    }
  });
});
