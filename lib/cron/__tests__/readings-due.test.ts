import { beforeEach, describe, expect, it, vi } from "vitest";

const { groupBy, inspFindMany, apptFindMany, notifFindMany, notifCreateMany } = vi.hoisted(() => ({
  groupBy: vi.fn(),
  inspFindMany: vi.fn(),
  apptFindMany: vi.fn(),
  notifFindMany: vi.fn(),
  notifCreateMany: vi.fn(),
}));
vi.mock("@/lib/prisma", () => ({
  prisma: {
    moistureReading: { groupBy: (...a: unknown[]) => groupBy(...a) },
    inspection: { findMany: (...a: unknown[]) => inspFindMany(...a) },
    jobAppointment: { findMany: (...a: unknown[]) => apptFindMany(...a) },
    notification: {
      findMany: (...a: unknown[]) => notifFindMany(...a),
      createMany: (...a: unknown[]) => notifCreateMany(...a),
    },
  },
}));

import {
  READINGS_DUE_TITLE,
  sendReadingsDueReminders,
} from "@/lib/cron/readings-due";

const NOW = new Date("2026-12-18T02:11:00Z");
const hoursAgo = (h: number) => new Date(NOW.getTime() - h * 3_600_000);

beforeEach(() => {
  vi.clearAllMocks();
  notifFindMany.mockResolvedValue([]);
  notifCreateMany.mockResolvedValue({ count: 0 });
  apptFindMany.mockResolvedValue([]);
});

function twoBusinesses() {
  groupBy.mockResolvedValue([
    { inspectionId: "job-A", _max: { recordedAt: hoursAgo(30) } },
    { inspectionId: "job-B", _max: { recordedAt: hoursAgo(50) } },
  ]);
  inspFindMany.mockResolvedValue([
    { id: "job-A", inspectionNumber: "NIR-1", propertyAddress: "1 A St", userId: "tech-A", user: { organization: { ownerId: "owner-A" } } },
    { id: "job-B", inspectionNumber: "NIR-2", propertyAddress: "2 B St", userId: "tech-B", user: { organization: { ownerId: "owner-B" } } },
  ]);
  apptFindMany.mockResolvedValue([{ inspectionId: "job-A", assignedUserId: "visit-tech-A" }]);
}

function sent(): Array<{ userId: string; link: string; title: string; message: string }> {
  return notifCreateMany.mock.calls.flatMap(([a]) => (a as { data: never[] }).data);
}

describe("drying readings due", () => {
  it("only asks for jobs whose latest valid reading is 24 hours to 14 days old", async () => {
    groupBy.mockResolvedValue([]);
    await sendReadingsDueReminders({ now: NOW });
    const args = groupBy.mock.calls[0][0] as {
      where: object;
      having: { recordedAt: { _max: { lt: Date; gte: Date } } };
    };
    expect(args.where).toEqual({ invalidatedAt: null });
    expect(args.having.recordedAt._max.lt).toEqual(hoursAgo(24));
    expect(args.having.recordedAt._max.gte).toEqual(hoursAgo(24 * 14));
    expect(inspFindMany).not.toHaveBeenCalled();
  });

  it("skips closed, billed, completed, rejected, archived and draft jobs", async () => {
    twoBusinesses();
    await sendReadingsDueReminders({ now: NOW });
    const where = (inspFindMany.mock.calls[0][0] as { where: { status: { in: string[] } } }).where;
    // Only submitted, still-worked jobs: never DRAFT, IN_BILLING or a finished state.
    expect([...where.status.in].sort()).toEqual(
      ["CLASSIFIED", "ESTIMATED", "PROCESSING", "SCOPED", "SUBMITTED"].sort(),
    );
  });

  it("tells each job's technician, visit assignee and owner, and nobody from another business", async () => {
    twoBusinesses();
    const res = await sendReadingsDueReminders({ now: NOW });
    const byUser = new Map<string, string[]>();
    for (const n of sent()) byUser.set(n.userId, [...(byUser.get(n.userId) ?? []), n.link]);
    expect(Object.fromEntries(byUser)).toEqual({
      "tech-A": ["/dashboard/inspections/job-A"],
      "visit-tech-A": ["/dashboard/inspections/job-A"],
      "owner-A": ["/dashboard/inspections/job-A"],
      "tech-B": ["/dashboard/inspections/job-B"],
      "owner-B": ["/dashboard/inspections/job-B"],
    });
    expect(sent().every((n) => n.title === READINGS_DUE_TITLE)).toBe(true);
    expect(sent().find((n) => n.userId === "tech-B")?.message).toMatch(/NIR-2, 2 B St: no moisture readings for 50 hours/);
    expect(res.itemsProcessed).toBe(5);
  });

  it("never sends the same person the same job twice in a day", async () => {
    twoBusinesses();
    notifFindMany.mockImplementation(async (args: { where: { link: string } }) =>
      args.where.link === "/dashboard/inspections/job-A"
        ? [{ userId: "tech-A" }, { userId: "owner-A" }, { userId: "visit-tech-A" }]
        : [],
    );
    const res = await sendReadingsDueReminders({ now: NOW });
    expect(sent().map((n) => n.userId).sort()).toEqual(["owner-B", "tech-B"]);
    expect(res.metadata).toMatchObject({ alreadyToday: 3, notified: 2 });
  });

  it("a dry run writes nothing", async () => {
    twoBusinesses();
    const res = await sendReadingsDueReminders({ now: NOW, dryRun: true });
    expect(notifCreateMany).not.toHaveBeenCalled();
    expect(res.metadata).toMatchObject({ notified: 5, dryRun: true });
  });
});
