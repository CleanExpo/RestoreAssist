import { beforeEach, describe, expect, it, vi } from "vitest";

const userFindMany = vi.fn();
const userUpdate = vi.fn();
const enrolmentFindMany = vi.fn().mockResolvedValue([]);
const grantFindMany = vi.fn().mockResolvedValue([]);
const freeAddonFindMany = vi.fn().mockResolvedValue([]);
const sendTrialExpiringEmail = vi.fn();

vi.mock("@/lib/prisma", () => ({
  prisma: {
    user: {
      findMany: (...args: unknown[]) => userFindMany(...args),
      update: (...args: unknown[]) => userUpdate(...args),
    },
    foundingTrialEnrolment: {
      findMany: (...args: unknown[]) => enrolmentFindMany(...args),
    },
    subscriptionEvent: { findMany: (...args: unknown[]) => grantFindMany(...args) },
    workspace: { findMany: (...args: unknown[]) => freeAddonFindMany(...args) },
  },
}));
vi.mock("@/lib/email", () => ({
  sendTrialExpiringEmail: (...args: unknown[]) =>
    sendTrialExpiringEmail(...args),
}));
vi.mock("@/lib/email-retry", async (importOriginal) => {
  const original = await importOriginal<typeof import("@/lib/email-retry")>();
  return {
    ...original,
    sendWithRetry: (send: () => Promise<unknown>) => send(),
  };
});

const deliverEmailOnce = vi.fn();
vi.mock("@/lib/email-delivery-ledger", () => ({
  deliverEmailOnce: (...args: unknown[]) => deliverEmailOnce(...args),
}));

import { sendTrialReminders } from "../trial-reminders";

describe("sendTrialReminders delivery receipts", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    const expiry = new Date(Date.now() + 12 * 60 * 60 * 1000);
    userFindMany
      .mockResolvedValueOnce([
        {
          id: "trial_1",
          email: "owner@realco.com",
          name: "Owner",
          trialEndsAt: expiry,
          trialReminderSentAt: null,
        },
      ])
      .mockResolvedValueOnce([]);
  });

  it("leaves a Founding Trial business to its own notices", async () => {
    enrolmentFindMany.mockResolvedValueOnce([{ organization: { ownerId: "trial_1" } }]);

    const result = await sendTrialReminders();

    expect(result.itemsProcessed).toBe(0);
    expect(deliverEmailOnce).not.toHaveBeenCalled();
  });

  it("still sends the ordinary reminder when the programme cannot be read", async () => {
    enrolmentFindMany.mockRejectedValueOnce(new Error("no such table"));
    deliverEmailOnce.mockResolvedValueOnce({ messageId: "m1", replayed: false });

    expect((await sendTrialReminders()).itemsProcessed).toBe(1);
  });

  it("but not to a Founding Trial business, which may have turned these emails off", async () => {
    enrolmentFindMany.mockRejectedValueOnce(new Error("no such table"));
    grantFindMany.mockResolvedValueOnce([{ userId: "trial_1" }]);

    expect((await sendTrialReminders()).itemsProcessed).toBe(0);
    expect(deliverEmailOnce).not.toHaveBeenCalled();
  });

  it("nor to one whose grant was never logged, known by its free add-ons", async () => {
    enrolmentFindMany.mockRejectedValueOnce(new Error("no such table"));
    freeAddonFindMany.mockResolvedValueOnce([{ ownerId: "trial_1" }]);

    expect((await sendTrialReminders()).itemsProcessed).toBe(0);
    expect(deliverEmailOnce).not.toHaveBeenCalled();
  });

  it("does not count or stamp a null email result", async () => {
    deliverEmailOnce.mockRejectedValueOnce(new Error("no receipt"));
    sendTrialExpiringEmail.mockResolvedValueOnce(null);

    const result = await sendTrialReminders();

    expect(result.itemsProcessed).toBe(0);
    expect(userUpdate).not.toHaveBeenCalled();
  });

  it("dry-run counts candidates without sending or stamping", async () => {
    const result = await sendTrialReminders({ dryRun: true });

    expect(result.itemsProcessed).toBe(0);
    expect(result.metadata).toMatchObject({
      dryRun: true,
      windows: { "3-day": 1 },
    });
    expect(deliverEmailOnce).not.toHaveBeenCalled();
    expect(sendTrialExpiringEmail).not.toHaveBeenCalled();
    expect(userUpdate).not.toHaveBeenCalled();
  });
});

describe("sendTrialReminders backlog guard (RA-7645)", () => {
  // Production never ran this job. The first live run must not reach back to
  // trials that have already ended: every window starts at "now" or later.
  it("only selects trials ending between now and three days from now", async () => {
    vi.clearAllMocks();
    userFindMany.mockReset();
    userFindMany.mockResolvedValue([]);
    const before = Date.now();

    await sendTrialReminders();

    const after = Date.now();
    expect(userFindMany).toHaveBeenCalledTimes(2);
    for (const [arg] of userFindMany.mock.calls as Array<
      [{ where: { subscriptionStatus: string; trialEndsAt: { gte: Date; lt: Date } } }]
    >) {
      expect(arg.where.subscriptionStatus).toBe("TRIAL");
      expect(arg.where.trialEndsAt.gte.getTime()).toBeGreaterThanOrEqual(before);
      expect(arg.where.trialEndsAt.lt.getTime()).toBeLessThanOrEqual(
        after + 3 * 24 * 60 * 60 * 1000,
      );
    }
  });
});

describe("sendTrialReminders windows meet across a late run (RA-8215)", () => {
  type Where = { where: { trialEndsAt: { gte: Date; lt: Date } } };
  async function windowsAt(iso: string) {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date(iso));
    userFindMany.mockReset();
    userFindMany.mockResolvedValue([]);
    await sendTrialReminders();
    vi.useRealTimers();
    const [threeDay, oneDay] = (userFindMany.mock.calls as Array<[Where]>).map(
      ([arg]) => arg.where.trialEndsAt,
    );
    return { threeDay, oneDay };
  }
  // The query is half-open: gte from, lt to.
  const covers = (w: { gte: Date; lt: Date }, iso: string) =>
    w.gte.getTime() <= Date.parse(iso) && Date.parse(iso) < w.lt.getTime();

  // Codex review of f92935c: the 22:11 line on 10 Dec is dropped and the
  // hourly tick catches it up at 23:07. Both trials below fell in the gap.
  it("a trial ending between the missed line and the catch-up gets its one-day reminder the day before", async () => {
    const onTime = await windowsAt("2026-12-09T22:11:00Z");
    const late = await windowsAt("2026-12-10T23:07:00Z");
    const end = "2026-12-10T22:40:00Z";
    expect(covers(onTime.oneDay, end) || covers(late.oneDay, end)).toBe(true);
  });

  it("a trial ending inside the late run's shift still gets its three-day reminder", async () => {
    const onTime = await windowsAt("2026-12-09T22:11:00Z");
    const late = await windowsAt("2026-12-10T23:07:00Z");
    const end = "2026-12-12T22:40:00Z";
    expect(covers(onTime.threeDay, end) || covers(late.threeDay, end)).toBe(true);
  });

  it("no trial is in both windows of one run, and no window reaches back before now", async () => {
    for (const iso of ["2026-12-10T22:11:00Z", "2026-12-11T00:07:00Z", "2026-12-11T21:53:00Z"]) {
      const w = await windowsAt(iso);
      expect(w.oneDay.lt.getTime(), iso).toBeLessThanOrEqual(w.threeDay.gte.getTime());
      // Codex review of 7457ad4: a trial ending exactly where the windows touch
      // is in the three-day window only.
      const edge = w.threeDay.gte.toISOString();
      expect(covers(w.threeDay, edge) && !covers(w.oneDay, edge), iso).toBe(true);
      expect(w.oneDay.gte.getTime(), iso).toBe(Date.parse(iso));
      expect(w.threeDay.gte.getTime(), iso).toBeGreaterThan(Date.parse(iso));
    }
  });

  it("over consecutive days with any start time up to three hours late, each window meets the next", async () => {
    for (const [a, b] of [
      ["2026-12-09T22:11:00Z", "2026-12-11T00:59:00Z"],
      ["2026-12-09T23:59:00Z", "2026-12-10T22:11:00Z"],
      ["2026-12-09T22:11:00Z", "2026-12-10T22:11:00Z"],
    ]) {
      const first = await windowsAt(a);
      const second = await windowsAt(b);
      // Three-day: the next window opens no later than this one closes.
      expect(second.threeDay.gte.getTime(), `${a} ${b}`).toBeLessThanOrEqual(
        first.threeDay.lt.getTime(),
      );
      // One-day: everything that has not ended by the next run is reached today.
      expect(first.oneDay.lt.getTime(), `${a} ${b}`).toBeGreaterThan(Date.parse(b));
    }
  });
});

describe("sendTrialReminders sends one reminder to a trial on the window edge (RA-8215)", () => {
  it("a trial ending exactly where the one-day and three-day windows touch gets one email", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    // A late run: the slot is 2026-12-10T22:00Z, so the one-day window is
    // capped at, and the three-day window opens at, 2026-12-12T22:00Z.
    vi.setSystemTime(new Date("2026-12-11T21:53:00Z"));
    const edge = new Date("2026-12-12T22:00:00Z");
    const user = { id: "edge_1", email: "edge@realco.com", name: "Edge", trialEndsAt: edge, trialReminderSentAt: null };
    // A database honouring the query: return the user only where the
    // half-open range selects it.
    userFindMany.mockReset();
    userFindMany.mockImplementation(async ({ where }: { where: { trialEndsAt: { gte: Date; lt?: Date; lte?: Date } } }) => {
      const { gte, lt, lte } = where.trialEndsAt;
      const inRange =
        edge >= gte && (lt ? edge < lt : true) && (lte ? edge <= lte : true);
      return inRange ? [user] : [];
    });
    deliverEmailOnce.mockReset();
    deliverEmailOnce.mockResolvedValue({ messageId: "m", replayed: false });

    await sendTrialReminders();
    vi.useRealTimers();

    expect(deliverEmailOnce).toHaveBeenCalledTimes(1);
    expect(deliverEmailOnce.mock.calls[0][0].kind).toBe("TRIAL_3-day");
  });
});

