/**
 * RA-8215 — a daily production job runs at most once per daily slot, against
 * real Postgres (CI Unit Tests provisions it). This is what makes the hourly
 * catch-up and the manual `job` dispatch safe: a repeat call the same day is
 * answered "skipped" and the handler, which sends the emails, never runs.
 *
 * The guard keys on the real job name, so each test starts by clearing that
 * job's rows in the current slot of the test database, and cleans up after.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { prisma } from "@/lib/prisma";
import { dailySlotStart } from "../production-schedule";
import { ALREADY_RAN_THIS_SLOT, runCronJob } from "../runner";

const JOB = "winback";
const CADENCE = "daily@23" as const;

describe.skipIf(!process.env.DATABASE_URL)(
  "runCronJob once per daily slot (RA-8215)",
  () => {
    const planted: string[] = [];

    const clearSlot = () =>
      prisma.cronJobRun.deleteMany({
        where: {
          OR: [
            { id: { in: planted.splice(0) } },
            { jobName: JOB, startedAt: { gte: dailySlotStart(CADENCE, new Date())! } },
          ],
        },
      });

    beforeEach(clearSlot);
    afterEach(clearSlot);

    async function plant(status: string, startedAt: Date) {
      const row = await prisma.cronJobRun.create({
        data: { jobName: JOB, status, startedAt },
        select: { id: true },
      });
      planted.push(row.id);
    }

    it("a second call in the same slot is skipped and its handler never runs", async () => {
      const first = vi.fn().mockResolvedValue({ itemsProcessed: 1 });
      const second = vi.fn().mockResolvedValue({ itemsProcessed: 1 });

      expect((await runCronJob(JOB, first)).status).toBe("completed");
      const repeat = await runCronJob(JOB, second);

      expect(first).toHaveBeenCalledTimes(1);
      expect(repeat.status).toBe("skipped");
      expect(repeat.metadata?.reason).toBe(ALREADY_RAN_THIS_SLOT);
      expect(second).not.toHaveBeenCalled();
    });

    it("a run from the previous slot does not block today's run", async () => {
      const slot = dailySlotStart(CADENCE, new Date())!;
      await plant("completed", new Date(slot.getTime() - 60_000));

      const ran = vi.fn().mockResolvedValue({ itemsProcessed: 0 });
      expect((await runCronJob(JOB, ran)).status).toBe("completed");
      expect(ran).toHaveBeenCalledTimes(1);
    });

    it("a failed run in this slot does not block a retry", async () => {
      const slot = dailySlotStart(CADENCE, new Date())!;
      await plant("failed", new Date(Math.max(slot.getTime(), Date.now() - 60_000)));

      const retry = vi.fn().mockResolvedValue({ itemsProcessed: 0 });
      expect((await runCronJob(JOB, retry)).status).toBe("completed");
      expect(retry).toHaveBeenCalledTimes(1);
    });
  },
);
