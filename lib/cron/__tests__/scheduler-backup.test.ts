/**
 * RA-8843 / D-032 — where the backup scheduler runs, how often it looks, and
 * that the slot gate never stops a job when the database cannot answer. The
 * claim rules themselves are proved on real Postgres in
 * scheduler-backup.integration.test.ts.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";

const mocks = vi.hoisted(() => ({
  findFirst: vi.fn(),
  findUnique: vi.fn(),
  upsert: vi.fn(),
  updateMany: vi.fn(),
  transaction: vi.fn(),
}));

vi.mock("@/lib/prisma", () => ({
  prisma: {
    cronJobRun: {
      findFirst: mocks.findFirst,
      findUnique: mocks.findUnique,
      upsert: mocks.upsert,
      updateMany: mocks.updateMany,
    },
    $transaction: mocks.transaction,
  },
}));

import {
  BACKUP_CLAIM_HEADER,
  backupClaimId,
  backupDueCrons,
  gateScheduledCall,
  slotStart,
} from "../cron-slots";
import { startSchedulerBackup } from "../scheduler-backup";

const NOW = new Date("2026-12-03T08:07:00.000Z");
const SECRET = "fake-cron-secret-for-tests";

function liveHost() {
  vi.stubEnv("NODE_ENV", "production");
  vi.stubEnv("VERCEL", "");
  vi.stubEnv("NEXT_PUBLIC_APP_URL", "https://restoreassist.app");
  vi.stubEnv("NEXTAUTH_URL", "https://restoreassist.app");
  vi.stubEnv("CRON_SECRET", SECRET);
}

beforeEach(() => {
  vi.spyOn(console, "error").mockImplementation(() => {});
  vi.spyOn(console, "log").mockImplementation(() => {});
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  vi.useRealTimers();
  for (const m of Object.values(mocks)) m.mockReset();
});

describe("slotStart", () => {
  it.each([
    ["every15", "2026-12-03T08:00:00.000Z"],
    ["hourly", "2026-12-03T08:00:00.000Z"],
    ["daily@08", "2026-12-03T08:00:00.000Z"],
    ["daily@09", "2026-12-02T09:00:00.000Z"],
  ] as const)("%s", (cadence, expected) => {
    expect(slotStart(cadence, NOW).toISOString()).toBe(expected);
  });
});

describe("backupDueCrons away from a quarter-hour boundary", () => {
  // The timer fires at boot plus five minutes, so almost never on a boundary.
  const due = (time: string) =>
    backupDueCrons(new Date(`2026-12-03T${time}:00.000Z`)).map((c) => c.path);

  it("takes the quarter's tick jobs and the daily jobs two hours past", () => {
    expect(due("08:22")).toEqual([
      "sync-xero-payments",
      "storage-mirror",
      "storage-mirror-recovery",
      "cron-watchdog",
      "trial-reminders",
      "winback",
      "pricing-setup-reminders",
    ]);
  });

  it("leaves a daily job alone until its hour is two hours old", () => {
    expect(due("21:07")).not.toContain("cron-watchdog");
    expect(due("21:07")).toContain("pricing-setup-reminders");
    expect(due("22:00")).toContain("cron-watchdog");
  });
});

describe("the slot gate when the database cannot answer", () => {
  const request = (headers: Record<string, string> = {}) =>
    new NextRequest("http://localhost/api/cron/storage-mirror", { headers });

  it("runs an outside call and logs it", async () => {
    mocks.transaction.mockRejectedValue(new Error("db down"));

    await expect(
      gateScheduledCall(request(), "storage-mirror"),
    ).resolves.toBeNull();

    expect(console.error).toHaveBeenCalledWith(
      expect.stringContaining("running the job"),
      expect.anything(),
    );
  });

  it("refuses a backup call whose claim it cannot confirm, and records no outside call", async () => {
    vi.useFakeTimers({ now: NOW });
    mocks.updateMany.mockRejectedValue(new Error("db down"));
    const claimId = backupClaimId("storage-mirror", slotStart("every15", NOW));

    const response = await gateScheduledCall(
      request({ [BACKUP_CLAIM_HEADER]: claimId }),
      "storage-mirror",
    );

    expect(await response?.json()).toMatchObject({ status: "skipped" });
    expect(mocks.updateMany).toHaveBeenCalledTimes(1);
    expect(mocks.transaction).not.toHaveBeenCalled();
  });
});

describe("where the backup runs", () => {
  it.each([
    ["a development server", { NODE_ENV: "development" }],
    ["the Vercel sandbox", { VERCEL: "1" }],
    ["a host with no CRON_SECRET", { CRON_SECRET: "" }],
  ])("starts nothing on %s", async (_label, env) => {
    vi.useFakeTimers({ now: NOW });
    liveHost();
    for (const [k, v] of Object.entries(env)) vi.stubEnv(k, v);

    const stop = startSchedulerBackup();
    await vi.advanceTimersByTimeAsync(60 * 60_000);

    expect(mocks.findFirst).not.toHaveBeenCalled();
    expect(console.log).toHaveBeenCalledWith(
      expect.stringContaining("[scheduler-backup] off:"),
    );
    stop();
  });

  it("looks five minutes after boot, then every five, and survives a failed read", async () => {
    vi.useFakeTimers({ now: NOW });
    liveHost();
    mocks.findFirst.mockRejectedValue(new Error("db down"));

    const stop = startSchedulerBackup();
    startSchedulerBackup();
    await vi.advanceTimersByTimeAsync(5 * 60_000 - 1);
    expect(mocks.findFirst).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(mocks.findFirst).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(5 * 60_000);
    expect(mocks.findFirst).toHaveBeenCalledTimes(2);
    expect(console.error).toHaveBeenCalledWith(
      expect.stringContaining("check did not run"),
      expect.anything(),
    );

    stop();
    await vi.advanceTimersByTimeAsync(60 * 60_000);
    expect(mocks.findFirst).toHaveBeenCalledTimes(2);
  });

  it("never runs two passes at once in one process", async () => {
    vi.useFakeTimers({ now: NOW });
    liveHost();
    mocks.findFirst.mockReturnValue(new Promise(() => {}));

    const stop = startSchedulerBackup();
    await vi.advanceTimersByTimeAsync(30 * 60_000);

    expect(mocks.findFirst).toHaveBeenCalledTimes(1);
    stop();
  });
});

describe("instrumentation register()", () => {
  it("starts the backup even when the watch cannot start", async () => {
    vi.resetModules();
    const startBackup = vi.fn(() => () => {});
    vi.doMock("../scheduler-deadman", () => ({
      startSchedulerWatch: () => {
        throw new Error("watch broke");
      },
    }));
    vi.doMock("../scheduler-backup", () => ({
      startSchedulerBackup: startBackup,
    }));
    vi.doMock("@/lib/observability", () => ({ reportError: vi.fn() }));
    const { register } = await import("../../../instrumentation");

    vi.stubEnv("NEXT_RUNTIME", "nodejs");
    await register();

    expect(startBackup).toHaveBeenCalledTimes(1);
    vi.doUnmock("../scheduler-deadman");
    vi.doUnmock("../scheduler-backup");
    vi.doUnmock("@/lib/observability");
  });
});
