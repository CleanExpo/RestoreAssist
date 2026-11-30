/**
 * Trial full plan (D-030) — provider webhooks are stored at ingest whatever
 * the connection owner's plan, exactly as before RA-8728. The ingest route
 * never asks for the owner's access: the dispatch side (canDispatchWebhook,
 * processXeroWebhookBatch and the payment drains, through
 * ownerMayDispatchIntegrationWork) decides, and closes a never-paid owner's
 * stored event as SKIPPED with a reason, so a record is kept
 * (lib/integrations/__tests__/trial-full-plan-dispatch.test.ts).
 *
 * The owner rows are still provided, and a failing owner read is simulated,
 * to show the route does not depend on them.
 */
import { createHmac } from "crypto";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";
import type { FakeIntegrationRow } from "@/tests/helpers/fake-integration-table";

const DAY = 24 * 60 * 60 * 1000;

const h = vi.hoisted(() => ({
  users: {} as Record<string, Record<string, unknown>>,
  rows: [] as Record<string, unknown>[],
  userReadFails: false,
  webhookEventCreate: vi.fn(),
}));

vi.mock("@/lib/integrations/dev-mode", () => ({ isIntegrationDevMode: () => false }));
vi.mock("@/lib/entitlements/require-addon", () => ({
  getReadyWorkspaceOwnedBy: async () => null,
}));
vi.mock("@/lib/webhook-audit", () => ({ recordWebhookFailure: async () => undefined }));
vi.mock("@/lib/prisma", async () => {
  const { fakeFindMany: findMany } = await import("@/tests/helpers/fake-integration-table");
  return {
    prisma: {
      user: {
        findUnique: async ({ where }: { where: { id: string } }) => {
          if (h.userReadFails) throw new Error("database unavailable");
          return h.users[where.id] ?? null;
        },
      },
      integration: {
        findMany: (args: never) => findMany(h.rows as FakeIntegrationRow[])(args),
      },
      externalClient: { findMany: async () => [] },
      webhookEvent: { create: (...a: unknown[]) => h.webhookEventCreate(...a) },
    },
  };
});

import { POST as xero } from "../xero/route";
import { POST as quickbooks } from "../quickbooks/route";
import { POST as myob } from "../myob/route";
import { POST as servicem8 } from "../servicem8/route";

const OWNERS = {
  "ended-trial": { subscriptionStatus: "TRIAL", trialEndsAt: new Date(Date.now() - DAY) },
  paid: { subscriptionStatus: "ACTIVE" },
  "current-trial": { subscriptionStatus: "TRIAL", trialEndsAt: new Date(Date.now() + 20 * DAY) },
} as const;
type Owner = keyof typeof OWNERS;

const SECRETS = {
  XERO_WEBHOOK_KEY: "xero-key",
  QUICKBOOKS_WEBHOOK_TOKEN: "qbo-token",
  MYOB_WEBHOOK_SECRET: "myob-secret",
  SERVICEM8_WEBHOOK_SECRET: "sm8-secret",
};

function connection(owner: Owner, provider: string): FakeIntegrationRow {
  return {
    id: `${provider.toLowerCase()}-${owner}`,
    userId: owner,
    workspaceId: null,
    provider,
    name: { XERO: "Xero", QUICKBOOKS: "QuickBooks", MYOB: "MYOB", SERVICEM8: "ServiceM8" }[provider],
    icon: null,
    config: null,
    status: "CONNECTED",
    tenantId: provider === "XERO" || provider === "MYOB" ? "org-1" : null,
    realmId: provider === "QUICKBOOKS" ? "realm-1" : null,
    companyId: null,
    tokenExpiresAt: null,
    accessToken: "ciphertext",
  };
}

const now = () => new Date().toISOString();
const sign = (key: string, body: string, encoding: "base64" | "hex") =>
  createHmac("sha256", key).update(body).digest(encoding);

function post(path: string, body: unknown, header: string, key: string, encoding: "base64" | "hex") {
  const raw = JSON.stringify(body);
  return new NextRequest(`http://localhost/api/webhooks/${path}`, {
    method: "POST",
    body: raw,
    headers: { [header]: sign(key, raw, encoding) },
  });
}

const ROUTES = {
  xero: {
    provider: "XERO",
    send: () =>
      xero(post("xero", {
        events: [{ tenantId: "org-1", eventType: "UPDATE", resourceType: "INVOICE", resourceId: "x-1", eventDateUtc: now() }],
      }, "x-xero-signature", SECRETS.XERO_WEBHOOK_KEY, "base64")),
  },
  quickbooks: {
    provider: "QUICKBOOKS",
    send: () =>
      quickbooks(post("quickbooks", {
        eventNotifications: [{
          realmId: "realm-1",
          dataChangeEvent: { entities: [{ name: "Invoice", id: "1", operation: "Update", lastUpdated: now() }] },
        }],
      }, "intuit-signature", SECRETS.QUICKBOOKS_WEBHOOK_TOKEN, "base64")),
  },
  myob: {
    provider: "MYOB",
    send: () =>
      myob(post("myob", {
        Events: [{ CompanyFileId: "org-1", EventDateTime: now(), EventType: "Created", ResourceType: "Contact.Customer" }],
      }, "x-myob-signature", SECRETS.MYOB_WEBHOOK_SECRET, "hex")),
  },
  servicem8: {
    provider: "SERVICEM8",
    send: () =>
      servicem8(post("servicem8", {
        service: "Job",
        entry: [{ uuid: "job-uuid-1", active: 1 }],
      }, "x-servicem8-signature", SECRETS.SERVICEM8_WEBHOOK_SECRET, "hex")),
  },
} as const;

beforeEach(() => {
  vi.clearAllMocks();
  vi.spyOn(console, "warn").mockImplementation(() => {});
  vi.spyOn(console, "log").mockImplementation(() => {});
  vi.spyOn(console, "error").mockImplementation(() => {});
  for (const [k, v] of Object.entries(SECRETS)) vi.stubEnv(k, v);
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
        ...plan,
      },
    ]),
  );
  h.userReadFails = false;
  h.webhookEventCreate.mockResolvedValue({ id: "evt-1" });
});

describe.each(Object.entries(ROUTES))("POST /api/webhooks/%s", (_name, route) => {
  it.each(["ended-trial", "paid", "current-trial"] as const)(
    "stores a %s owner's event for the dispatch side to judge",
    async (owner) => {
      h.rows = [connection(owner, route.provider)];
      const res = await route.send();
      expect(res.status).toBe(200);
      expect(h.webhookEventCreate).toHaveBeenCalledTimes(1);
      expect(h.webhookEventCreate.mock.calls[0][0]).toMatchObject({
        data: { integrationId: `${route.provider.toLowerCase()}-${owner}`, status: "PENDING" },
      });
    },
  );

  it("does not read the owner's plan at ingest, so a failing owner read cannot drop the event", async () => {
    h.rows = [connection("ended-trial", route.provider)];
    h.userReadFails = true;
    const res = await route.send();
    expect(res.status).toBe(200);
    expect(h.webhookEventCreate).toHaveBeenCalledTimes(1);
  });
});
