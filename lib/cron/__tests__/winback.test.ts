import { beforeEach, describe, expect, it, vi } from "vitest";

const userFindMany = vi.fn();
const sendWinbackEmail = vi.fn();

vi.mock("@/lib/prisma", () => ({
  prisma: { user: { findMany: (...args: unknown[]) => userFindMany(...args) } },
}));
vi.mock("@/lib/email", () => ({
  sendWinbackEmail: (...args: unknown[]) => sendWinbackEmail(...args),
}));
vi.mock("@/lib/email-retry", async (importOriginal) => {
  const original = await importOriginal<typeof import("@/lib/email-retry")>();
  return {
    ...original,
    sendWithRetry: (send: () => Promise<unknown>) => send(),
  };
});

import { dailySlotStart } from "../production-schedule";
import { sendWinback } from "../winback";

describe("sendWinback delivery receipts", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    userFindMany.mockResolvedValue([
      {
        id: "expired_1",
        email: "owner@realco.com",
        name: "Owner",
        subscriptionEndsAt: new Date(Date.now() - 30 * 24 * 60 * 60 * 1000),
      },
    ]);
  });

  it("does not count a null email result as sent", async () => {
    sendWinbackEmail.mockResolvedValueOnce(null);

    const result = await sendWinback();

    expect(result.itemsProcessed).toBe(0);
    expect(result.metadata).toMatchObject({ sent: 0, failed: 1 });
  });
});

describe("sendWinback backlog guard (RA-7645)", () => {
  // Production never ran this job. The first live run must only reach the
  // accounts that expired 30 days ago (a 24-hour window), never everyone who
  // has ever lapsed.
  it("only selects subscriptions that ended 30 days ago, give or take 12 hours", async () => {
    vi.clearAllMocks();
    userFindMany.mockReset();
    userFindMany.mockResolvedValue([]);
    const DAY = 24 * 60 * 60 * 1000;
    const before = Date.now();

    await sendWinback();

    const after = Date.now();
    expect(userFindMany).toHaveBeenCalledTimes(1);
    const [arg] = userFindMany.mock.calls[0] as [
      { where: { subscriptionStatus: string; subscriptionEndsAt: { gte: Date; lte: Date } } },
    ];
    expect(arg.where.subscriptionStatus).toBe("EXPIRED");
    // RA-8215: the window opens at the daily slot (the latest 23:00 UTC), so
    // a late run still meets the previous run's window. It reaches back at
    // most to that slot's own 30-day mark, never further.
    const slot = dailySlotStart("daily@23", new Date(before))!.getTime();
    expect(arg.where.subscriptionEndsAt.gte.getTime()).toBe(
      slot - 30 * DAY - 12 * 60 * 60 * 1000,
    );
    expect(
      arg.where.subscriptionEndsAt.lte.getTime() - arg.where.subscriptionEndsAt.gte.getTime(),
    ).toBeLessThanOrEqual(2 * DAY);
    expect(arg.where.subscriptionEndsAt.lte.getTime()).toBeLessThanOrEqual(
      after - 30 * DAY + 12 * 60 * 60 * 1000,
    );
  });
});

describe("sendWinback window meets across a late run (RA-8215)", () => {
  type Where = { where: { subscriptionEndsAt: { gte: Date; lte: Date } } };
  async function windowAt(iso: string) {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date(iso));
    userFindMany.mockReset();
    userFindMany.mockResolvedValue([]);
    await sendWinback();
    vi.useRealTimers();
    return (userFindMany.mock.calls[0] as [Where])[0].where.subscriptionEndsAt;
  }

  // Codex review of f92935c: the 23:11 line on 10 Dec is dropped and caught
  // up at 00:07 on 11 Dec. An expiry at 10 Nov 11:40Z fell in the gap.
  it("an expiry between the two windows is selected by one of them", async () => {
    const onTime = await windowAt("2026-12-09T23:11:00Z");
    const late = await windowAt("2026-12-11T00:07:00Z");
    const expiry = Date.parse("2026-11-10T11:40:00Z");
    const inOnTime = onTime.gte.getTime() <= expiry && expiry <= onTime.lte.getTime();
    const inLate = late.gte.getTime() <= expiry && expiry <= late.lte.getTime();
    expect(inOnTime || inLate).toBe(true);
    // The next window opens no later than the previous one closed.
    expect(late.gte.getTime()).toBeLessThanOrEqual(onTime.lte.getTime());
  });
});

