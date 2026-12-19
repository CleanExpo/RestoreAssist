/**
 * RA-8215: the cron-watchdog operator alert is sent at most once per slot.
 *
 * Slot semantics (technical ruling, 11 Dec 2026): a daily job's slot is the
 * 24-hour slot that starts at its scheduled UTC hour, not the UTC calendar
 * day. cron-watchdog is daily@20, so its slot runs from 20:00 UTC to 20:00 UTC
 * the next day.
 *
 * These tests drive the real route and the real outbound email ledger
 * (deliverEmailOnce) against an in-memory ledger table; only the provider,
 * the database reads and the health analysis are faked.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

type LedgerRow = Record<string, unknown> & { idempotencyKey: string };

// vi.mock factories are hoisted above every other statement, so the
// in-memory ledger table they use is built with vi.hoisted.
const { ledger, outboundEmailDelivery } = vi.hoisted(() => {
  const ledger = new Map<string, LedgerRow>();

  function matches(row: LedgerRow, where: Record<string, unknown>): boolean {
    return Object.entries(where).every(([k, v]) => (row[k] ?? null) === (v ?? null));
  }

  const outboundEmailDelivery = {
    create: async ({ data }: { data: LedgerRow }) => {
      if (ledger.has(data.idempotencyKey)) {
        throw Object.assign(new Error("Unique constraint failed"), { code: "P2002" });
      }
      const row = { ...data };
      ledger.set(data.idempotencyKey, row);
      return row;
    },
    findUnique: async ({ where }: { where: { idempotencyKey: string } }) =>
      ledger.get(where.idempotencyKey) ?? null,
    updateMany: async ({
      where,
      data,
    }: {
      where: LedgerRow;
      data: Record<string, unknown>;
    }) => {
      const row = ledger.get(where.idempotencyKey);
      if (!row || !matches(row, where)) return { count: 0 };
      for (const [k, v] of Object.entries(data)) {
        const inc = (v as { increment?: number } | null)?.increment;
        row[k] = typeof inc === "number" ? Number(row[k] ?? 0) + inc : v;
      }
      return { count: 1 };
    },
  };

  return { ledger, outboundEmailDelivery };
});

vi.mock("@/lib/prisma", () => ({
  prisma: {
    cronJobRun: {
      findFirst: async () => null,
      count: async () => 0,
    },
    outboundEmailDelivery,
  },
}));

const sendEmail = vi.fn();
vi.mock("@/lib/email-send", () => ({
  sendEmail: (...args: unknown[]) => sendEmail(...args),
}));

const emailConfigured = vi.fn();
vi.mock("@/lib/email/resolve-platform-config", () => ({
  isEmailServiceConfigured: () => emailConfigured(),
}));

vi.mock("@/lib/env", () => ({
  readEnv: (name: string) =>
    name === "CRON_ALERT_EMAIL" ? "ops@example.com" : undefined,
}));

vi.mock("@/lib/cron", () => ({
  verifyCronAuth: () => null,
  // The real runner's once-per-slot run guard is tested in lib/cron. Here the
  // watchdog body runs every time, as it does after a failed run is retried,
  // so only the alert's own once-per-slot guard stands between two emails.
  runCronJob: async (_name: string, handler: () => Promise<object>) => ({
    ...(await handler()),
    status: "completed",
  }),
}));

vi.mock("@/lib/cron/cron-slots", () => ({
  gateScheduledCall: async () => null,
}));

vi.mock("@/lib/cron/expected-jobs", () => ({
  PRODUCTION_MONITORED_CRONS: [{ jobName: "winback", path: "winback" }],
  analyzeCronHealth: () => ({
    healthy: false,
    monitoredCount: 1,
    problems: [{ jobName: "winback", kind: "stale", detail: "no run" }],
  }),
  renderCronAlertHtml: () => "<p>winback is stale</p>",
}));

import { GET } from "../route";

async function runWatchdogAt(iso: string) {
  vi.setSystemTime(new Date(iso));
  const res = await GET({} as never);
  return (await res.json()) as {
    status: string;
    metadata: { alerted: boolean; alertSkipped?: string };
  };
}

beforeEach(() => {
  ledger.clear();
  sendEmail.mockReset();
  let n = 0;
  sendEmail.mockImplementation(async () => `msg_${++n}`);
  emailConfigured.mockReset();
  emailConfigured.mockReturnValue(true);
  vi.useFakeTimers({ toFake: ["Date"] });
});

afterEach(() => {
  vi.useRealTimers();
});

describe("cron-watchdog alert: at most one email per slot (RA-8215 slot semantics)", () => {
  it("sends one alert email when the watchdog runs twice in the same slot", async () => {
    // Both runs are in the slot that starts 2026-12-11 20:00 UTC: the second
    // is the next UTC calendar day but before 20:00 UTC, so the same slot.
    const first = await runWatchdogAt("2026-12-11T20:11:00Z");
    const second = await runWatchdogAt("2026-12-12T19:30:00Z");

    expect(sendEmail).toHaveBeenCalledTimes(1);
    expect(first.metadata.alerted).toBe(true);
    expect(second.metadata.alerted).toBe(false);
    expect(second.metadata.alertSkipped).toBe("already-alerted-this-slot");
  });

  it("alerts again in the next slot, even on the same UTC calendar day (slot, not calendar day)", async () => {
    // 19:30 UTC is in the slot that began 2026-12-10 20:00 UTC; 20:11 UTC
    // starts the next slot. Same UTC calendar day, two slots, two alerts.
    await runWatchdogAt("2026-12-11T19:30:00Z");
    await runWatchdogAt("2026-12-11T20:11:00Z");
    // One full slot later: a third slot, a third alert.
    await runWatchdogAt("2026-12-12T20:11:00Z");

    expect(sendEmail).toHaveBeenCalledTimes(3);
  });

  it("does not spend the slot's one alert while email is not configured", async () => {
    emailConfigured.mockReturnValue(false);
    const unconfigured = await runWatchdogAt("2026-12-11T20:11:00Z");
    expect(sendEmail).not.toHaveBeenCalled();
    expect(unconfigured.metadata.alerted).toBe(false);
    expect(unconfigured.metadata.alertSkipped).toBe("email-not-configured");

    emailConfigured.mockReturnValue(true);
    const configured = await runWatchdogAt("2026-12-11T21:07:00Z");
    expect(sendEmail).toHaveBeenCalledTimes(1);
    expect(configured.metadata.alerted).toBe(true);
  });

  it("never resends in the slot after a send whose outcome is unknown", async () => {
    // sendEmail returns null when the provider gives no message id. The
    // ledger cannot prove nothing was sent, so the slot's alert is not retried.
    sendEmail.mockResolvedValueOnce(null);
    const unknown = await runWatchdogAt("2026-12-11T20:11:00Z");
    const retry = await runWatchdogAt("2026-12-11T21:07:00Z");

    expect(sendEmail).toHaveBeenCalledTimes(1);
    expect(unknown.metadata.alertSkipped).toBe("delivery-pending");
    expect(retry.metadata.alertSkipped).toBe("delivery-pending");
  });
});
