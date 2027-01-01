/**
 * Trial full plan (D-030) — queue and webhook consumers check the owner's
 * integration access before doing external work for a connected row.
 *
 * Covers the webhook drains (processWebhookEvent and the QuickBooks/MYOB
 * payment drains through canDispatchWebhook, and processXeroWebhookBatch) and
 * the Zoho outbound queue. A refused owner's queued item is closed as SKIPPED
 * with a reason (so it never sits at the head of the queue starving paying
 * businesses); the Integration row itself is never deleted or re-statused.
 * The guard is the real checkIntegrationAccess, judged on the owner's row.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

const DAY = 24 * 60 * 60 * 1000;

const h = vi.hoisted(() => ({
  users: {} as Record<string, Record<string, unknown>>,
  userReadFails: false,
  integration: null as null | Record<string, unknown>,
  events: [] as Record<string, unknown>[],
  zohoJobs: [] as Record<string, unknown>[],
  webhookEventUpdate: vi.fn(),
  webhookEventUpdateMany: vi.fn(),
  integrationUpdateMany: vi.fn(),
  integrationUpdate: vi.fn(),
  zohoJobUpdate: vi.fn(),
  zohoJobUpdateMany: vi.fn(),
  queueInvoiceSync: vi.fn(),
  createQuickBooksClient: vi.fn(),
  qboGetPayment: vi.fn(),
  zohoUpsert: vi.fn(),
  // Successive answers for integration.findMany (the OAuth selection); when
  // empty, the current h.integration is returned. Counts every selection.
  integrationFindManyQueue: [] as Record<string, unknown>[][],
  integrationFindManyCalls: 0,
  zohoClientIds: [] as string[],
  invoiceFindFirst: vi.fn(),
}));

vi.mock("@/lib/integrations/dev-mode", () => ({ isIntegrationDevMode: () => false }));
vi.mock("@/lib/entitlements/require-addon", () => ({
  getReadyWorkspaceOwnedBy: async () => null,
}));
vi.mock("@/lib/jobs/webhook-reclaim", () => ({
  reclaimStaleWebhookEvents: async () => 0,
  WEBHOOK_MAX_RETRIES: 5,
}));
vi.mock("@/lib/prisma", () => ({
  prisma: {
    user: {
      findUnique: async ({ where }: { where: { id: string } }) => {
        if (h.userReadFails) throw new Error("database unavailable");
        return h.users[where.id] ?? null;
      },
    },
    webhookEvent: {
      findMany: async () => h.events,
      findUnique: async ({ where }: { where: { id: string } }) => {
        const e = h.events.find((x) => x.id === where.id);
        return e ? { ...e, integration: h.integration } : null;
      },
      updateMany: (...a: unknown[]) => h.webhookEventUpdateMany(...a),
      update: (...a: unknown[]) => h.webhookEventUpdate(...a),
    },
    integration: {
      findUnique: async () => h.integration,
      findMany: async () => {
        h.integrationFindManyCalls++;
        if (h.integrationFindManyQueue.length > 0) return h.integrationFindManyQueue.shift();
        return h.integration ? [h.integration] : [];
      },
      findFirst: async () => (h.integration ? { id: h.integration.id } : null),
      update: (...a: unknown[]) => h.integrationUpdate(...a),
      updateMany: (...a: unknown[]) => h.integrationUpdateMany(...a),
    },
    invoice: { findFirst: (...a: unknown[]) => h.invoiceFindFirst(...a) },
    zohoSyncJob: {
      findMany: async () => h.zohoJobs,
      findUnique: async () => h.zohoJobs[0],
      updateMany: (...a: unknown[]) => h.zohoJobUpdateMany(...a),
      update: (...a: unknown[]) => h.zohoJobUpdate(...a),
    },
    externalClient: { upsert: async () => ({}), findUnique: async () => null },
    externalJob: { upsert: async () => ({}), findUnique: async () => null },
    $transaction: (save: (tx: unknown) => unknown) =>
      save({
        $queryRaw: async (sql: { sql: string }) =>
          sql.sql.includes('FROM "Integration"') ? [h.integration] : [],
        $executeRaw: async () => 1,
        externalJob: { upsert: async () => ({}) },
      }),
  },
}));
vi.mock("@/lib/integrations/sync-queue", () => ({
  queueInvoiceSync: (...a: unknown[]) => h.queueInvoiceSync(...a),
}));
vi.mock("@/lib/services/xero/credentials", () => ({
  getValidXeroAccessToken: async () => ({ ok: true, data: "token" }),
}));
vi.mock("@/lib/integrations/quickbooks/client", () => ({
  createQuickBooksClient: (...a: unknown[]) => h.createQuickBooksClient(...a),
}));
vi.mock("@/lib/integrations/myob/client", () => ({
  createMYOBClient: vi.fn(async () => ({ getCustomerPayment: vi.fn() })),
}));
vi.mock("@/lib/integrations/zoho/client", () => ({
  ZohoClient: class {
    constructor(id: string) {
      h.zohoClientIds.push(id);
    }
    forConnection() {
      return this;
    }
    upsertRecord(...a: unknown[]) {
      return h.zohoUpsert(...a);
    }
  },
}));

import { processWebhookEvent, processQboMyobPendingPayments } from "../webhook-processor";
import { processXeroWebhookBatch } from "../xero/webhook-processor";
import { processZohoSyncBatch } from "../zoho/queue";
import {
  businessOwnerHasPaidHistory,
  ownerMayDispatchIntegrationWork,
} from "../subscription-guard";

const OWNERS = {
  "ended-trial": { subscriptionStatus: "TRIAL", trialEndsAt: new Date(Date.now() - DAY) },
  paid: { subscriptionStatus: "ACTIVE" },
  "current-trial": { subscriptionStatus: "TRIAL", trialEndsAt: new Date(Date.now() + 20 * DAY) },
  // Businesses that have paid (a Stripe subscription, or lifetime access) but
  // that checkIntegrationAccess refuses today. Before RA-8728 no background
  // job asked it, so their sync ran; D-030 keeps that.
  "past-due-paid": { subscriptionStatus: "PAST_DUE", subscriptionId: "sub_pd" },
  "stale-active-paid": {
    subscriptionStatus: "ACTIVE",
    subscriptionEndsAt: new Date(Date.now() - 3 * DAY),
    subscriptionId: "sub_stale",
  },
  "canceled-paid": {
    subscriptionStatus: "CANCELED",
    subscriptionEndsAt: new Date(Date.now() - 3 * DAY),
    subscriptionId: "sub_cx",
  },
  lifetime: { subscriptionStatus: null, lifetimeAccess: true },
  // ACTIVE is written only by payment paths (a paid one-time purchase has no
  // subscriptionId) and admin scripts, so it is paid history even with a
  // renewal date that was never refreshed.
  "stale-active-no-sub": {
    subscriptionStatus: "ACTIVE",
    subscriptionEndsAt: new Date(Date.now() - 3 * DAY),
  },
  // A trial that ran out and was never paid.
  "expired-never-paid": { subscriptionStatus: "EXPIRED", trialEndsAt: new Date(Date.now() - DAY) },
  // An invited technician (no plan of their own) in the PAST_DUE paid
  // business; the business owner's history is the one judged.
  "tech-of-past-due-paid": {
    role: "USER",
    organization: { ownerId: "past-due-paid" },
    subscriptionStatus: null,
  },
} as const;
type Owner = keyof typeof OWNERS;
const PAID_HISTORY: Owner[] = [
  "past-due-paid",
  "stale-active-paid",
  "canceled-paid",
  "lifetime",
  "tech-of-past-due-paid",
  "stale-active-no-sub",
];
const ALLOWED: Owner[] = ["paid", "current-trial"];

function integrationFor(owner: Owner, provider: "XERO" | "QUICKBOOKS" | "ZOHO") {
  return {
    id: `${provider.toLowerCase()}-${owner}`,
    userId: owner,
    workspaceId: null,
    provider,
    name: provider === "QUICKBOOKS" ? "QuickBooks" : provider === "XERO" ? "Xero" : "Zoho",
    icon: null,
    config: null,
    status: "CONNECTED",
    tenantId: provider === "QUICKBOOKS" ? null : "org-1",
    realmId: provider === "QUICKBOOKS" ? "realm-1" : null,
    companyId: null,
    tokenExpiresAt: null,
  };
}

const ownerSkipped = (id: string) =>
  expect(h.webhookEventUpdate).toHaveBeenCalledWith({
    where: { id },
    data: expect.objectContaining({
      status: "SKIPPED",
      errorMessage: expect.stringContaining("no integration access"),
    }),
  });

const claimWrite = expect.objectContaining({ data: { status: "PROCESSING" } });

/** Refused before any claim: only an unclaimed, unfinished row is closed. */
const unclaimedOwnerSkipped = (id: string) => {
  expect(h.webhookEventUpdateMany).toHaveBeenCalledWith({
    where: { id, status: { notIn: ["PROCESSING", "COMPLETED"] } },
    data: expect.objectContaining({
      status: "SKIPPED",
      errorMessage: expect.stringContaining("no integration access"),
    }),
  });
  expect(h.webhookEventUpdateMany).not.toHaveBeenCalledWith(claimWrite);
};

beforeEach(() => {
  vi.clearAllMocks();
  vi.spyOn(console, "warn").mockImplementation(() => {});
  vi.spyOn(console, "log").mockImplementation(() => {});
  vi.spyOn(console, "error").mockImplementation(() => {});
  h.users = Object.fromEntries(
    Object.entries(OWNERS).map(([id, plan]) => [
      id,
      {
        id,
        role: "ADMIN",
        organization: null,
        subscriptionPlan: null,
        subscriptionEndsAt: null,
        trialEndsAt: null,
        lifetimeAccess: false,
        subscriptionId: null,
        ...plan,
      },
    ]),
  );
  h.userReadFails = false;
  h.events = [];
  h.zohoJobs = [];
  h.integration = null;
  h.integrationFindManyQueue = [];
  h.integrationFindManyCalls = 0;
  h.zohoClientIds = [];
  h.webhookEventUpdate.mockResolvedValue({});
  h.webhookEventUpdateMany.mockResolvedValue({ count: 1 });
  h.integrationUpdateMany.mockResolvedValue({ count: 1 });
  h.zohoJobUpdate.mockResolvedValue({});
  h.zohoJobUpdateMany.mockResolvedValue({ count: 1 });
  h.queueInvoiceSync.mockResolvedValue("job-1");
  h.qboGetPayment.mockResolvedValue(null);
  h.createQuickBooksClient.mockResolvedValue({ getPayment: h.qboGetPayment });
  h.invoiceFindFirst.mockResolvedValue({ id: "inv-1", userId: "u" });
  h.zohoUpsert.mockResolvedValue("zoho-1");
});

describe("Xero webhook drain (processXeroWebhookBatch)", () => {
  function queueXeroEvent(owner: Owner) {
    h.integration = integrationFor(owner, "XERO");
    h.events = [
      {
        id: "evt-1",
        integrationId: h.integration.id,
        eventType: "invoice.updated",
        payload: { tenantId: "org-1", resourceId: "x-1" },
      },
    ];
  }

  it("closes an ended-trial owner's event as SKIPPED without doing its work", async () => {
    queueXeroEvent("ended-trial");
    const r = await processXeroWebhookBatch();
    expect(h.queueInvoiceSync).not.toHaveBeenCalled();
    expect(h.invoiceFindFirst).not.toHaveBeenCalled();
    ownerSkipped("evt-1");
    expect(r.skipped).toBe(1);
    expect(h.integrationUpdate).not.toHaveBeenCalled();
    expect(h.integrationUpdateMany).not.toHaveBeenCalled();
  });

  it.each(ALLOWED)("still does the work for a %s owner", async (owner) => {
    queueXeroEvent(owner);
    const r = await processXeroWebhookBatch();
    expect(h.queueInvoiceSync).toHaveBeenCalledWith("inv-1", "XERO", "NORMAL");
    expect(r.processed).toBe(1);
  });
});

describe("background dispatch for a business that has paid (D-030 narrowing)", () => {
  function queueXeroEvent(owner: Owner) {
    h.integration = integrationFor(owner, "XERO");
    h.events = [
      {
        id: "evt-1",
        integrationId: h.integration.id,
        eventType: "invoice.updated",
        payload: { tenantId: "org-1", resourceId: "x-1" },
      },
    ];
  }

  it.each(PAID_HISTORY)("still does the work for a %s owner", async (owner) => {
    queueXeroEvent(owner);
    const r = await processXeroWebhookBatch();
    expect(h.queueInvoiceSync).toHaveBeenCalledWith("inv-1", "XERO", "NORMAL");
    expect(r.processed).toBe(1);
    expect(h.webhookEventUpdate).not.toHaveBeenCalledWith(
      expect.objectContaining({ data: expect.objectContaining({ status: "SKIPPED" }) }),
    );
  });

  it.each(PAID_HISTORY)("ownerMayDispatchIntegrationWork answers yes for a %s owner", async (owner) => {
    await expect(
      ownerMayDispatchIntegrationWork(integrationFor(owner, "XERO"), "test"),
    ).resolves.toBe(true);
  });

  it.each(PAID_HISTORY)("businessOwnerHasPaidHistory is true for a %s owner", async (owner) => {
    await expect(businessOwnerHasPaidHistory(owner)).resolves.toBe(true);
  });

  it.each(["ended-trial", "current-trial", "expired-never-paid"] as const)(
    "businessOwnerHasPaidHistory is false for a %s owner with no subscription",
    async (owner) => {
      await expect(businessOwnerHasPaidHistory(owner)).resolves.toBe(false);
    },
  );

  it.each(["ended-trial", "expired-never-paid"] as const)(
    "still skips a %s owner that never paid",
    async (owner) => {
      await expect(
        ownerMayDispatchIntegrationWork(integrationFor(owner, "XERO"), "test"),
      ).resolves.toBe(false);
    },
  );

  it("throws, never answers no, when the paid-history read fails", async () => {
    h.userReadFails = true;
    await expect(
      ownerMayDispatchIntegrationWork(integrationFor("past-due-paid", "XERO"), "test"),
    ).rejects.toThrow("database unavailable");
  });
});

describe("QuickBooks payment drain (processQboMyobPendingPayments)", () => {
  function queueQboEvent(owner: Owner) {
    h.integration = integrationFor(owner, "QUICKBOOKS");
    h.events = [
      {
        id: "evt-q",
        provider: "QUICKBOOKS",
        integrationId: h.integration.id,
        eventType: "payment.created",
        payload: { id: "pay-1" },
        retryCount: 0,
      },
    ];
  }

  it("closes an ended-trial owner's event as SKIPPED before claiming it", async () => {
    queueQboEvent("ended-trial");
    const r = await processQboMyobPendingPayments();
    expect(h.createQuickBooksClient).not.toHaveBeenCalled();
    unclaimedOwnerSkipped("evt-q");
    expect(r.skipped).toBe(1);
  });

  it("leaves the event untouched when the access check itself fails", async () => {
    queueQboEvent("paid");
    h.userReadFails = true;
    await expect(processQboMyobPendingPayments()).rejects.toThrow("database unavailable");
    expect(h.webhookEventUpdate).not.toHaveBeenCalled();
    expect(h.webhookEventUpdateMany).not.toHaveBeenCalled();
  });

  it.each(ALLOWED)("still claims and resolves a %s owner's event", async (owner) => {
    queueQboEvent(owner);
    await processQboMyobPendingPayments();
    expect(h.webhookEventUpdateMany).toHaveBeenCalledWith(claimWrite);
    expect(h.createQuickBooksClient).toHaveBeenCalled();
  });
});

describe("generic webhook event (processWebhookEvent)", () => {
  function queueQboInvoiceEvent(owner: Owner) {
    h.integration = integrationFor(owner, "QUICKBOOKS");
    h.events = [
      {
        id: "evt-g",
        provider: "QUICKBOOKS",
        integrationId: h.integration.id,
        eventType: "invoice.updated",
        payload: {},
        retryCount: 0,
      },
    ];
  }

  it("closes an ended-trial owner's event as SKIPPED before claiming it", async () => {
    queueQboInvoiceEvent("ended-trial");
    await processWebhookEvent("evt-g");
    unclaimedOwnerSkipped("evt-g");
  });

  // The access check runs before the claim, so another worker can claim or
  // finish the event in between. The refusal must leave such a row alone.
  it.each([
    ["PROCESSING", "PROCESSING"],
    ["COMPLETED", "COMPLETED"],
    ["PENDING", "SKIPPED"],
    ["FAILED", "SKIPPED"],
    ["SKIPPED", "SKIPPED"],
  ])("never overwrites a claimed or completed event: a refused %s row ends %s", async (before, after) => {
    queueQboInvoiceEvent("ended-trial");
    const row = h.events[0];
    row.status = before;
    // Both write shapes, applied to the row as the database would apply them.
    const apply = async (args: unknown) => {
      const { where, data } = args as {
        where: { status?: { notIn?: string[] } };
        data: { status: string };
      };
      if (where.status?.notIn?.includes(String(row.status))) return { count: 0 };
      row.status = data.status;
      return { count: 1 };
    };
    h.webhookEventUpdateMany.mockImplementation(apply);
    h.webhookEventUpdate.mockImplementation(apply);
    await processWebhookEvent("evt-g");
    expect(row.status).toBe(after);
  });

  it.each(ALLOWED)("still claims a %s owner's event", async (owner) => {
    queueQboInvoiceEvent(owner);
    await processWebhookEvent("evt-g");
    expect(h.webhookEventUpdateMany).toHaveBeenCalledWith(claimWrite);
  });
});

describe("Zoho outbound queue (processZohoSyncBatch)", () => {
  /** What was written to this line, leaving out the look for abandoned ones. */
  const written = () =>
    h.zohoJobUpdateMany.mock.calls.map(([call]) => call).filter((call) => call.where.id);

  function queueZohoJob(owner: Owner) {
    h.integration = integrationFor(owner, "ZOHO");
    h.zohoJobs = [
      {
        id: "zjob-1",
        userId: owner,
        entityType: "JOB",
        status: "PENDING",
        payload: { id: "job-1", address: "1 Test St", status: "OPEN", description: "" },
        retryCount: 0,
      },
    ];
  }

  it("closes an ended-trial owner's job as SKIPPED without calling Zoho or touching the row", async () => {
    queueZohoJob("ended-trial");
    const r = await processZohoSyncBatch();
    expect(h.zohoUpsert).not.toHaveBeenCalled();
    // Closed with a compare-and-set, never claimed for delivery.
    expect(written()).toEqual([
      {
        where: { id: "zjob-1", status: "PENDING" },
        data: expect.objectContaining({
          status: "SKIPPED",
          errorMessage: expect.stringContaining("no integration access"),
        }),
      },
    ]);
    expect(h.zohoJobUpdate).not.toHaveBeenCalled();
    expect(h.integrationUpdateMany).not.toHaveBeenCalled();
    expect(r).toEqual({ processed: 0, failed: 0 });
  });

  it("leaves the job untouched when the access check itself fails", async () => {
    queueZohoJob("paid");
    h.userReadFails = true;
    await expect(processZohoSyncBatch()).rejects.toThrow("database unavailable");
    expect(written()).toEqual([]);
    expect(h.zohoJobUpdate).not.toHaveBeenCalled();
  });

  it.each(ALLOWED)("still delivers a %s owner's job", async (owner) => {
    queueZohoJob(owner);
    const r = await processZohoSyncBatch();
    expect(h.zohoUpsert).toHaveBeenCalled();
    expect(r.processed).toBe(1);
  });

  // Codex review round 2 (P1): the first selection finds no ready connection,
  // so the owner check was skipped, and the delivery then selected again and
  // found a now-ready connection. The decision and the external call must use
  // the one row selected once.
  it("never calls out, and never selects again, when the first selection finds no connection", async () => {
    queueZohoJob("ended-trial");
    h.integrationFindManyQueue = [[]];
    const r = await processZohoSyncBatch();
    expect(h.zohoUpsert).not.toHaveBeenCalled();
    expect(h.zohoClientIds).toEqual([]);
    expect(h.integrationFindManyCalls).toBe(1);
    // Recorded as the delivery failure path records it.
    expect(h.zohoJobUpdateMany).toHaveBeenCalledWith({
      where: expect.objectContaining({ id: "zjob-1", status: "PROCESSING" }),
      data: { status: "PENDING", retryCount: 1, errorMessage: "No active Zoho connection" },
    });
    expect(h.integrationUpdateMany).not.toHaveBeenCalled();
    expect(r).toEqual({ processed: 0, failed: 1 });
  });

  it("dead-letters a job with no connection on its last attempt, and leaves every connection as it is", async () => {
    queueZohoJob("ended-trial");
    h.zohoJobs[0].retryCount = 2;
    h.integrationFindManyQueue = [[]];
    await processZohoSyncBatch();
    expect(h.zohoUpsert).not.toHaveBeenCalled();
    expect(h.zohoJobUpdateMany).toHaveBeenCalledWith({
      where: expect.objectContaining({ id: "zjob-1", status: "PROCESSING" }),
      data: { status: "FAILED", retryCount: 3, errorMessage: "No active Zoho connection" },
    });
    // It failed on none of them, and one may have been connected since.
    expect(h.integrationUpdateMany).not.toHaveBeenCalled();
  });

  it("delivers a paid owner's job through the checked row, selected once", async () => {
    queueZohoJob("paid");
    const r = await processZohoSyncBatch();
    expect(h.zohoClientIds).toEqual(["zoho-paid"]);
    expect(h.integrationFindManyCalls).toBe(1);
    expect(r.processed).toBe(1);
  });
});
