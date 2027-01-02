import { beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";

const integrationFindFirst = vi.fn();
const integrationFindMany = vi.fn();
const webhookEventCreate = vi.fn();
const verifyXeroWebhookSignature = vi.fn();
const recordWebhookFailure = vi.fn();

vi.mock("@/lib/integrations/sync-queue", () => ({ queueInvoiceSync: vi.fn() }));
vi.mock("@/lib/services/xero/credentials", () => ({ getValidXeroAccessToken: vi.fn() }));
vi.mock("@/lib/prisma", () => ({
  prisma: {
    integration: {
      findFirst: (...args: unknown[]) => integrationFindFirst(...args),
      findMany: (...args: unknown[]) => integrationFindMany(...args),
    },
    webhookEvent: {
      create: (...args: unknown[]) => webhookEventCreate(...args),
    },
  },
}));
vi.mock("@/lib/integrations/xero/webhook-processor", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/integrations/xero/webhook-processor")>()),
  verifyXeroWebhookSignature: (...args: unknown[]) =>
    verifyXeroWebhookSignature(...args),
}));
vi.mock("@/lib/webhook-audit", () => ({
  recordWebhookFailure: (...args: unknown[]) => recordWebhookFailure(...args),
}));

import { POST } from "../route";
import { fakeFindFirst, fakeFindMany, type FakeIntegrationRow } from "@/tests/helpers/fake-integration-table";

/** Serve findMany/findFirst from these rows, honouring the route's where (RA-8446). */
function useConnections(rows: FakeIntegrationRow[]) {
  integrationFindMany.mockImplementation(fakeFindMany(rows));
  integrationFindFirst.mockImplementation(fakeFindFirst(rows));
}

function integration(overrides: Record<string, unknown> = {}) {
  return { id: "integration_1", userId: "owner_1", workspaceId: "workspace_1",
    provider: "XERO", name: "Custom accounting connection", icon: null,
    tenantId: "tenant_1", status: "CONNECTED", accessToken: "ciphertext", ...overrides };
}

function event(tenantId: unknown = "tenant_1") {
  return { tenantId, resourceId: "shared-external-id", resourceType: "INVOICE", eventType: "UPDATE" };
}

function requestWithEvents(events: unknown[]) {
  const raw = JSON.stringify({ events });
  return new NextRequest("http://localhost/api/webhooks/xero", {
    method: "POST",
    body: raw,
    headers: { "x-xero-signature": "sig" },
  });
}

beforeEach(() => {
  integrationFindFirst.mockReset();
  integrationFindMany.mockReset();
  webhookEventCreate.mockReset();
  verifyXeroWebhookSignature.mockReset();
  recordWebhookFailure.mockReset();
  process.env.XERO_WEBHOOK_KEY = "key";

  verifyXeroWebhookSignature.mockReturnValue(true);
  useConnections([integration()]);
  webhookEventCreate.mockResolvedValue({ id: "event_1" });
});

describe("POST /api/webhooks/xero — freshness gate", () => {
  it("accepts a genuine provider retry a couple of hours old (previously rejected at the 5-minute gate)", async () => {
    const twoHoursAgo = new Date(Date.now() - 2 * 60 * 60 * 1000).toISOString();

    const response = await POST(
      requestWithEvents([
        {
          tenantId: "tenant_1",
          eventDateUtc: twoHoursAgo,
          eventType: "CREATE",
          resourceType: "INVOICE",
        },
      ]),
    );
    const body = await response.json();

    expect(response.status).toBe(200);
    expect(body.processed).toBe(1);
  });

  it("still rejects a replay older than the 24h retry window", async () => {
    const twoDaysAgo = new Date(
      Date.now() - 48 * 60 * 60 * 1000,
    ).toISOString();

    const response = await POST(
      requestWithEvents([
        {
          tenantId: "tenant_1",
          eventDateUtc: twoDaysAgo,
          eventType: "CREATE",
          resourceType: "INVOICE",
        },
      ]),
    );

    expect(response.status).toBe(400);
    expect(webhookEventCreate).not.toHaveBeenCalled();
  });

  it("rejects an event dated more than 5 minutes in the future (RA-6987 clock-skew bound)", async () => {
    const sixMinutesAhead = new Date(
      Date.now() + 6 * 60 * 1000,
    ).toISOString();

    const response = await POST(
      requestWithEvents([
        {
          tenantId: "tenant_1",
          eventDateUtc: sixMinutesAhead,
          eventType: "CREATE",
          resourceType: "INVOICE",
        },
      ]),
    );

    expect(response.status).toBe(400);
    expect(webhookEventCreate).not.toHaveBeenCalled();
  });

  it("accepts an event within the 5 minute future clock-skew allowance", async () => {
    const twoMinutesAhead = new Date(
      Date.now() + 2 * 60 * 1000,
    ).toISOString();

    const response = await POST(
      requestWithEvents([
        {
          tenantId: "tenant_1",
          eventDateUtc: twoMinutesAhead,
          eventType: "CREATE",
          resourceType: "INVOICE",
        },
      ]),
    );
    const body = await response.json();

    expect(response.status).toBe(200);
    expect(body.processed).toBe(1);
  });

  it("relies on the idempotency guard so an accepted retry within the window is not double-processed", async () => {
    const oneHourAgo = new Date(Date.now() - 60 * 60 * 1000).toISOString();
    const err = Object.assign(new Error("dup"), { code: "P2002" });
    webhookEventCreate.mockRejectedValueOnce(err);

    const response = await POST(
      requestWithEvents([
        {
          tenantId: "tenant_1",
          eventDateUtc: oneHourAgo,
          eventType: "CREATE",
          resourceType: "INVOICE",
        },
      ]),
    );
    const body = await response.json();

    expect(response.status).toBe(200);
    // The duplicate create was swallowed (P2002) — not queued twice.
    expect(body.processed).toBe(0);
    expect(webhookEventCreate).toHaveBeenCalledTimes(1);
  });
});


it("asks Xero to send them again when one could not be saved, and saves the others", async () => {
  vi.spyOn(console, "error").mockImplementation(() => {});
  webhookEventCreate.mockRejectedValueOnce(new Error("database busy"));
  const response = await POST(requestWithEvents([event(), { ...event(), resourceId: "second" }]));
  expect(response.status).toBe(500);
  expect(webhookEventCreate).toHaveBeenCalledTimes(2);
  // Sent again: the one that was saved is a duplicate now, and that is fine.
  webhookEventCreate.mockResolvedValueOnce({ id: "event_1" }).mockRejectedValueOnce(Object.assign(new Error("dup"), { code: "P2002" }));
  expect((await POST(requestWithEvents([event(), { ...event(), resourceId: "second" }]))).status).toBe(200);
});

describe("POST /api/webhooks/xero — tenant and provider isolation", () => {
  it("binds each event in a mixed-tenant batch to its own integration", async () => {
    const rows = [integration(), integration({ id: "integration_2", userId: "owner_2", workspaceId: "workspace_2", tenantId: "tenant_2" })];
    useConnections(rows);
    const response = await POST(requestWithEvents([event(), event("tenant_2")]));
    expect(response.status).toBe(200);
    expect((await response.json()).processed).toBe(2);
    expect(webhookEventCreate.mock.calls.map(([arg]) => [arg.data.integrationId, arg.data.payload.tenantId]))
      .toEqual([["integration_1", "tenant_1"], ["integration_2", "tenant_2"]]);
    // Candidate reads carry identity metadata only; the RA-8446 credential
    // check is a separate SQL presence test that selects ids.
    const selects = integrationFindMany.mock.calls.map(([arg]) => arg.select).filter(select => !("id" in select && Object.keys(select).length === 1));
    expect(selects).toHaveLength(2);
    for (const select of selects) {
      expect(select).toEqual({ id: true, userId: true, workspaceId: true, provider: true, name: true, icon: true, config: true, tenantId: true, status: true });
    }
  });

  it("acknowledges an unknown tenant without dropping a later known event", async () => {
    useConnections([integration()]);
    const response = await POST(requestWithEvents([event("unknown"), event()]));
    expect(response.status).toBe(200);
    expect((await response.json()).processed).toBe(1);
    expect(webhookEventCreate).toHaveBeenCalledTimes(1);
    expect(webhookEventCreate.mock.calls[0][0].data.payload.tenantId).toBe("tenant_1");
  });

  it.each([undefined, null, "", "   ", 42])("rejects missing/invalid tenant %s anywhere before queueing", async (tenantId) => {
    const malformed = { ...event(), tenantId };
    const response = await POST(requestWithEvents([event(), malformed]));
    expect(response.status).toBe(400);
    expect(webhookEventCreate).not.toHaveBeenCalled();
  });

  it.each([
    { name: "OpenAI GPT", icon: "[ra:ai]" },
    { name: "Anthropic Claude", icon: null },
    { provider: "ASCORA" },
    { provider: "QUICKBOOKS" },
    { tenantId: "different-tenant" },
    { status: "DISCONNECTED" },
  ])("does not queue a nonmatching/AI integration %j", async (overrides) => {
    integrationFindMany.mockResolvedValue([integration(overrides)]);
    integrationFindFirst.mockResolvedValue(integration(overrides));
    const response = await POST(requestWithEvents([event()]));
    expect(response.status).toBe(200);
    expect((await response.json()).processed).toBe(0);
    expect(webhookEventCreate).not.toHaveBeenCalled();
  });

  it("does not arbitrarily choose an owner when two genuine connections share a tenant", async () => {
    integrationFindMany.mockResolvedValue([integration(), integration({ id: "second", userId: "other-owner" })]);
    const response = await POST(requestWithEvents([event()]));
    expect(response.status).toBe(200);
    expect((await response.json()).processed).toBe(0);
    expect(webhookEventCreate).not.toHaveBeenCalled();
  });

  it("ignores a legacy AI collision and uses the genuine tenant connection", async () => {
    integrationFindMany.mockResolvedValue([integration({ id: "legacy-ai", name: "OpenAI GPT", icon: "[ra:ai]" }), integration()]);
    const response = await POST(requestWithEvents([event()]));
    expect(response.status).toBe(200);
    expect(webhookEventCreate).toHaveBeenCalledWith(expect.objectContaining({ data: expect.objectContaining({ integrationId: "integration_1" }) }));
  });

  it("rejects a bad signature before any tenant lookup", async () => {
    verifyXeroWebhookSignature.mockReturnValue(false);
    const response = await POST(requestWithEvents([event()]));
    expect(response.status).toBe(401);
    expect(integrationFindMany).not.toHaveBeenCalled();
    expect(webhookEventCreate).not.toHaveBeenCalled();
  });
});


describe("Xero webhook bounded identity lookup", () => {
  it("includes internal config-only AI identity before deciding to queue", async () => {
    const row = integration({ config: JSON.stringify({ apiKeyType: "ANTHROPIC" }) });
    integrationFindMany.mockImplementation(({ select }) => [Object.fromEntries(Object.keys(select).map(key => [key, row[key as keyof typeof row]]))]);
    const response = await POST(requestWithEvents([event()]));
    expect((await response.json()).processed).toBe(0);
    expect(webhookEventCreate).not.toHaveBeenCalled();
  });

  it("bounds candidate reads and fails closed on overflow before filtering legacy AI rows", async () => {
    const rows = [integration(), ...Array.from({ length: 100 }, (_, index) => integration({ id: `ai-${index}`, name: "OpenAI GPT", icon: "[ra:ai]" }))];
    integrationFindMany.mockImplementation(({ take }) => take ? rows.slice(0, take) : rows);
    const response = await POST(requestWithEvents([event()]));
    expect((await response.json()).processed).toBe(0);
    expect(webhookEventCreate).not.toHaveBeenCalled();
    expect(integrationFindMany).toHaveBeenCalledWith(expect.objectContaining({ take: 101 }));
  });
});


describe("Xero webhook binding takes readiness from the owner (RA-8446)", () => {
  it.each(["SYNCING", "ERROR"])("queues for a %s connection the owner calls ready", async (status) => {
    useConnections([integration({ status })]);
    const response = await POST(requestWithEvents([event()]));
    expect((await response.json()).processed).toBe(1);
    expect(webhookEventCreate.mock.calls[0][0].data.integrationId).toBe("integration_1");
  });

  it.each([{ accessToken: null }, { accessToken: "" }])("does not store an event for a CONNECTED connection without stored credentials %j", async (overrides) => {
    useConnections([integration(overrides)]);
    const response = await POST(requestWithEvents([event()]));
    expect(response.status).toBe(200);
    expect((await response.json()).processed).toBe(0);
    expect(webhookEventCreate).not.toHaveBeenCalled();
  });

  it("uses the ready connection when a not-ready one shares the tenant", async () => {
    useConnections([integration({ id: "stale", userId: "other", accessToken: null }), integration()]);
    await POST(requestWithEvents([event()]));
    expect(webhookEventCreate.mock.calls.map(([arg]) => arg.data.integrationId)).toEqual(["integration_1"]);
  });

  it("acknowledges a not-ready event and still queues a later ready tenant's event", async () => {
    useConnections([integration(), integration({ id: "integration_2", tenantId: "tenant_2", accessToken: null })]);
    const response = await POST(requestWithEvents([event("tenant_2"), event()]));
    expect(response.status).toBe(200);
    expect((await response.json()).processed).toBe(1);
    expect(webhookEventCreate.mock.calls.map(([arg]) => arg.data.payload.tenantId)).toEqual(["tenant_1"]);
  });
});

describe("POST /api/webhooks/xero — Xero's real payload shape", () => {
  it("stores an eventCategory INVOICE UPDATE as invoice.updated, which the processor handles", async () => {
    // The shape Xero sends: eventCategory + eventType, no resourceType.
    const response = await POST(
      requestWithEvents([
        {
          resourceUrl: "https://api.xero.com/api.xro/2.0/Invoices/0e64a623",
          resourceId: "0e64a623-a1a6-4d0b-9a3c-7f3d5a1f1e6b",
          eventDateUtc: new Date().toISOString(),
          eventType: "UPDATE",
          eventCategory: "INVOICE",
          tenantId: "tenant_1",
          tenantType: "ORGANISATION",
        },
      ]),
    );

    expect(response.status).toBe(200);
    expect(webhookEventCreate).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ eventType: "invoice.updated" }),
      }),
    );
  });

  it("maps a CONTACT CREATE from eventCategory too", async () => {
    await POST(
      requestWithEvents([
        {
          resourceId: "c1",
          eventDateUtc: new Date().toISOString(),
          eventType: "CREATE",
          eventCategory: "CONTACT",
          tenantId: "tenant_1",
        },
      ]),
    );

    expect(webhookEventCreate).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ eventType: "contact.created" }),
      }),
    );
  });
});
