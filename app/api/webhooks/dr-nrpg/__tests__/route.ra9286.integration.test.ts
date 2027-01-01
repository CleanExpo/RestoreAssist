/**
 * RA-9286: the same rules on a real Postgres, where the races are real.
 *
 * Runs only when DATABASE_URL is set (CI's migrated Postgres); skipped locally
 * without one. Only the credential check is mocked.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";
import { createHmac } from "crypto";

vi.mock("@/lib/auth/account-tokens", () => ({ isEncryptedToken: () => false }));

import { prisma } from "@/lib/prisma";
import { POST } from "../route";

const HAS_DB = !!process.env.DATABASE_URL;
const S = `ra9286-${Date.now().toString(36)}`;
const SECRET = `test-${S}`;
const RACES = 10;

let userId = "";
let integrationId = "";
const base = Date.now() - 60_000;

function deliver(jobId: string, event: string, atMs: number, status?: string) {
  const body = JSON.stringify({
    event,
    jobId,
    claimNumber: "CLM-TEST",
    propertyAddress: "1 Test St, Brisbane QLD 4000",
    status,
    timestamp: new Date(atMs).toISOString(),
  });
  const digest = createHmac("sha256", SECRET).update(body).digest("hex");
  return POST(
    new NextRequest("http://localhost/api/webhooks/dr-nrpg", {
      method: "POST",
      body,
      headers: { "x-drnrpg-signature": `sha256=${digest}` },
    }),
  );
}

const jobs = (drNrpgJobId: string) =>
  prisma.drNrpgJobSync.findMany({ where: { integrationId, drNrpgJobId }, take: 5 });
const inspectionCount = () => prisma.inspection.count({ where: { userId } });

describe.skipIf(!HAS_DB)("RA-9286 on a real database", () => {
  beforeAll(async () => {
    const user = await prisma.user.create({
      data: { email: `${S}@example.test`, name: S },
      select: { id: true },
    });
    userId = user.id;
    const integration = await prisma.drNrpgIntegration.create({
      data: { userId, drNrpgApiKey: "test", webhookSecret: SECRET },
      select: { id: true },
    });
    integrationId = integration.id;
  });

  afterAll(async () => {
    if (!userId) return;
    await prisma.inspection.deleteMany({ where: { userId } });
    await prisma.user.delete({ where: { id: userId } });
  });

  it("makes one job and one inspection from two identical events at once", async () => {
    for (let i = 0; i < RACES; i++) {
      const jobId = `${S}-twin-${i}`;
      const before = await inspectionCount();
      const results = await Promise.all([
        deliver(jobId, "job.dispatched", base),
        deliver(jobId, "job.dispatched", base),
      ]);

      expect(results.map((r) => r.status)).toEqual([200, 200]);
      const saved = await jobs(jobId);
      expect(saved).toHaveLength(1);
      expect(saved[0].inspectionId).toBeTruthy();
      expect(await inspectionCount()).toBe(before + 1);
    }
  });

  it("keeps the newer event when an older one is processed at the same time", async () => {
    for (let i = 0; i < RACES; i++) {
      const jobId = `${S}-order-${i}`;
      await Promise.all([
        deliver(jobId, "job.completed", base + 1000),
        deliver(jobId, "job.updated", base, "in_progress"),
      ]);

      const [saved] = await jobs(jobId);
      expect(saved.status).toBe("completed");
      expect(saved.lastEventType).toBe("job.completed");
    }
  });

  it("saves the job on the retry after the save fails part-way", async () => {
    const jobId = `${S}-retry`;
    // Postgres refuses a null byte in text, so the marker is written and then
    // the job row fails, inside the database.
    const logged: unknown[] = [];
    const spies = (["log", "warn", "error"] as const).map((level) =>
      vi.spyOn(console, level).mockImplementation((...args) => {
        logged.push(...args);
      }),
    );
    const failed = await deliver(jobId, "job.updated", base, "bad\u0000status");
    spies.forEach((spy) => spy.mockRestore());
    expect(failed.status).toBe(500);
    // Prisma prints its own errors too; neither may carry the job's details.
    const text = logged.map((l) => (typeof l === "string" ? l : JSON.stringify(l))).join("\n");
    expect(text).toContain("Saving the event failed");
    expect(text).not.toContain("Test St");
    expect(text).not.toContain("CLM-TEST");
    expect(
      await prisma.drNrpgWebhookEvent.count({
        where: { integrationId, drNrpgJobId: jobId },
      }),
    ).toBe(0);

    const retry = await deliver(jobId, "job.updated", base, "in_progress");
    expect(retry.status).toBe(200);
    expect(await jobs(jobId)).toHaveLength(1);
  });
});
