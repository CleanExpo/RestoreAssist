import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { getEffectiveStatus, isOverdueByDate } from "../invoice-status";

describe("invoice overdue rule", () => {
  // Local times on purpose: the rule compares with the start of the local day.
  const now = new Date(2026, 5, 15, 15, 0, 0);
  const startOfToday = new Date(2026, 5, 15);
  const thisMorning = new Date(2026, 5, 15, 9, 0, 0);
  const endOfYesterday = new Date(2026, 5, 14, 23, 59, 59);

  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(now);
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it.each([
    ["at the start of today", startOfToday, false],
    ["earlier today", thisMorning, false],
    ["at the end of yesterday", endOfYesterday, true],
  ])("an unpaid invoice due %s: overdue is %s", (_name, due, overdue) => {
    expect(isOverdueByDate("SENT", due, 100)).toBe(overdue);
  });

  it.each([
    ["SENT", true],
    ["VIEWED", true],
    ["PARTIALLY_PAID", true],
    ["OVERDUE", true],
    ["DRAFT", false],
    ["PAID", false],
    ["CANCELLED", false],
    ["WRITTEN_OFF", false],
    ["REFUNDED", false],
  ])("a %s invoice past its due date: overdue is %s", (status, overdue) => {
    expect(isOverdueByDate(status, endOfYesterday, 1)).toBe(overdue);
  });

  it("is not overdue when nothing is owing", () => {
    expect(isOverdueByDate("SENT", endOfYesterday, 0)).toBe(false);
  });

  it("keeps a draft as a draft after its due date", () => {
    expect(
      getEffectiveStatus({
        status: "DRAFT",
        dueDate: endOfYesterday,
        amountDue: 100,
      }),
    ).toBe("DRAFT");
  });

  it("shows an unknown stored status as a draft, not as sent", () => {
    expect(
      getEffectiveStatus({
        status: "NOT_A_STATUS",
        dueDate: endOfYesterday,
        amountDue: 100,
      }),
    ).toBe("DRAFT");
  });
});
