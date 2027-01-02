import { beforeEach, describe, expect, it, vi } from "vitest";

const db = vi.hoisted(() => ({
  user: { findUnique: vi.fn(), findUniqueOrThrow: vi.fn(), updateMany: vi.fn(), update: vi.fn() },
  addonPurchase: { findMany: vi.fn(async () => []) },
}));
vi.mock("@/lib/prisma", () => ({ prisma: db }));

import { firstOfNextMonth, getUserReportLimits } from "@/lib/report-limits";

const due = {
  subscriptionStatus: "ACTIVE", subscriptionPlan: "Monthly Plan", addonReports: 0,
  monthlyReportsUsed: 50, monthlyResetDate: new Date(2026, 0, 1), lifetimeAccess: false,
};

beforeEach(() => vi.clearAllMocks());

describe("the monthly reset when reading the allowance", () => {
  it("clears last month's count when the reset is due", async () => {
    db.user.findUnique.mockResolvedValueOnce({ ...due });
    db.user.updateMany.mockResolvedValueOnce({ count: 1 });
    expect(await getUserReportLimits("owner")).toMatchObject({ monthlyReportsUsed: 0, availableReports: 50 });
  });

  it("keeps a report charged by another request that reset the month first", async () => {
    db.user.findUnique.mockResolvedValueOnce({ ...due });
    db.user.findUniqueOrThrow.mockResolvedValueOnce({ monthlyReportsUsed: 1, monthlyResetDate: new Date("2099-01-01") });
    db.user.updateMany.mockResolvedValueOnce({ count: 0 });
    expect(await getUserReportLimits("owner")).toMatchObject({ monthlyReportsUsed: 1, availableReports: 49 });
    expect(db.user.updateMany.mock.calls[0][0].where).toEqual({
      id: "owner",
      monthlyResetDate: due.monthlyResetDate,
    });
    expect(db.user.update).not.toHaveBeenCalled();
  });
});

describe("firstOfNextMonth", () => {
  it.each([
    [2027, 0, 15, 2027, 1],
    [2027, 0, 29, 2027, 1],
    [2027, 0, 31, 2027, 1],
    [2028, 0, 30, 2028, 1], // leap year
    [2027, 2, 31, 2027, 3],
    [2027, 7, 31, 2027, 8],
    [2027, 11, 31, 2028, 0],
  ])("%i-%i-%i resets on the 1st of the month after", (year, month, day, toYear, toMonth) => {
    expect(firstOfNextMonth(new Date(year, month, day, 23, 59))).toEqual(new Date(toYear, toMonth, 1));
  });
});
