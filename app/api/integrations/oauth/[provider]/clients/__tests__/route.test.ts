import { beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";

const getServerSession = vi.fn();
const checkIntegrationAccess = vi.fn();
const integrationFindFirst = vi.fn();
const externalClientFindMany = vi.fn();
const clientFindFirst = vi.fn();
const clientUpdate = vi.fn();
const heldByEmail = vi.fn();
const externalClientFindFirst = vi.fn();
const clientUpsert = vi.fn();
const externalClientUpdate = vi.fn();

vi.mock("next-auth", () => ({
  getServerSession: (...args: unknown[]) => getServerSession(...args),
}));
vi.mock("@/lib/auth", () => ({ authOptions: {} }));
vi.mock("@/lib/integrations/subscription-guard", () => ({
  checkIntegrationAccess: (...args: unknown[]) =>
    checkIntegrationAccess(...args),
  createSubscriptionRequiredResponse: (result: unknown) => ({
    error: "Subscription required",
    result,
  }),
}));
vi.mock("@/lib/auth/assert-tenancy", () => ({
  resolveClientMatchScope: async () => ({ workspaceId: null }),
}));
vi.mock("@/lib/prisma", () => {
  const prisma = {
    $transaction: (work: (tx: unknown) => unknown) => work(prisma),
    $executeRaw: async () => 1,
    $queryRaw: (...args: unknown[]) => heldByEmail(...args),
    integration: {
      findFirst: (...args: unknown[]) => integrationFindFirst(...args),
    },
    externalClient: {
      findMany: (...args: unknown[]) => externalClientFindMany(...args),
      findFirst: (...args: unknown[]) => externalClientFindFirst(...args),
      update: (...args: unknown[]) => externalClientUpdate(...args),
    },
    client: {
      findFirst: (...args: unknown[]) => clientFindFirst(...args),
      upsert: (...args: unknown[]) => clientUpsert(...args),
      update: (...args: unknown[]) => clientUpdate(...args),
    },
  };
  return { prisma };
});

import { POST } from "../route";

function postRequest(body: unknown) {
  return new NextRequest(
    "http://localhost/api/integrations/oauth/xero/clients",
    {
      method: "POST",
      body: JSON.stringify(body),
    },
  );
}

function routeContext() {
  return { params: Promise.resolve({ provider: "xero" }) };
}

beforeEach(() => {
  getServerSession.mockReset();
  checkIntegrationAccess.mockReset();
  integrationFindFirst.mockReset();
  externalClientFindMany.mockReset();
  clientFindFirst.mockReset();
  clientUpsert.mockReset();
  clientUpdate.mockReset();
  externalClientFindFirst.mockReset().mockResolvedValue(null);
  heldByEmail.mockReset().mockResolvedValue([]);
  externalClientUpdate.mockReset();

  getServerSession.mockResolvedValue({ user: { id: "user_1" } });
  checkIntegrationAccess.mockResolvedValue({ isAllowed: true });
  integrationFindFirst.mockResolvedValue({ id: "integration_1" });
});

describe("POST /api/integrations/oauth/[provider]/clients", () => {
  it("creates exactly one Client per external client and links contactId", async () => {
    externalClientFindMany.mockResolvedValue([
      {
        id: "ext_1",
        externalId: "xero-1",
        name: "Jane Doe",
        email: "jane@example.com",
        phone: "0400000000",
        address: "1 Test St",
        contactId: null,
      },
    ]);
    clientUpsert.mockResolvedValue({ id: "client_1" });
    externalClientUpdate.mockResolvedValue({});

    const response = await POST(postRequest({ clientIds: ["xero-1"] }), routeContext());
    const body = await response.json();

    expect(response.status).toBe(200);
    expect(body.imported).toBe(1);
    expect(body.errors).toEqual([]);

    // Find-or-create by (userId, email) — never a bare create.
    expect(clientUpsert).toHaveBeenCalledTimes(1);
    expect(clientUpsert).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { userId_email: { userId: "user_1", email: "jane@example.com" }, workspaceId: null },
        create: expect.objectContaining({ workspaceId: null }),
      }),
    );

    // Link is written back onto ExternalClient.contactId (no `as any` needed).
    expect(externalClientUpdate).toHaveBeenCalledWith({
      where: { id: "ext_1", integrationId: "integration_1" },
      data: { contactId: "client_1" },
    });
  });

  it("is idempotent on re-import — does not create a second Client for an already-linked external", async () => {
    externalClientFindMany.mockResolvedValue([
      {
        id: "ext_1",
        externalId: "xero-1",
        name: "Jane Doe",
        email: "jane@example.com",
        phone: "0400000000",
        address: "1 Test St",
        contactId: "client_1", // already imported previously
      },
    ]);
    clientFindFirst.mockResolvedValue({ id: "client_1" }); // link still valid

    const response = await POST(postRequest({ clientIds: ["xero-1"] }), routeContext());
    const body = await response.json();

    expect(response.status).toBe(200);
    expect(body.imported).toBe(1);
    expect(clientUpsert).not.toHaveBeenCalled();
    expect(externalClientUpdate).not.toHaveBeenCalled();
  });

  it("reuses an unlinked leftover @client.local placeholder instead of creating @client.invalid", async () => {
    const legacyEmail = "ext-integration_1-xero-2@client.local";
    externalClientFindMany.mockResolvedValue([
      {
        id: "ext_2",
        externalId: "xero-2",
        name: "No Email Co",
        email: null,
        phone: null,
        address: null,
        contactId: null,
      },
    ]);
    clientFindFirst.mockImplementation(async ({ where }: { where: Record<string, unknown> }) => {
      const emailFilter = where.email as { in?: string[] } | string | undefined;
      if (emailFilter && typeof emailFilter === "object" && emailFilter.in?.includes(legacyEmail)) {
        return { id: "client_legacy", email: legacyEmail, workspaceId: null };
      }
      if (emailFilter === legacyEmail) {
        return { workspaceId: null };
      }
      return null;
    });
    clientUpsert.mockResolvedValue({ id: "client_legacy" });
    externalClientUpdate.mockResolvedValue({});

    const response = await POST(postRequest({ clientIds: ["xero-2"] }), routeContext());
    const body = await response.json();

    expect(response.status).toBe(200);
    expect(body.imported).toBe(1);
    expect(clientUpsert).toHaveBeenCalledTimes(1);
    expect(clientUpsert).toHaveBeenCalledWith(
      expect.objectContaining({
        where: {
          workspaceId: null,
          userId_email: { userId: "user_1", email: legacyEmail },
        },
      }),
    );
    expect(externalClientUpdate).toHaveBeenCalledWith({
      where: { id: "ext_2", integrationId: "integration_1" },
      data: { contactId: "client_legacy" },
    });
  });

  it("gives an email-less external client a stable placeholder email instead of colliding on empty string", async () => {
    externalClientFindMany.mockResolvedValue([
      {
        id: "ext_2",
        externalId: "xero-2",
        name: "No Email Co",
        email: null,
        phone: null,
        address: null,
        contactId: null,
      },
    ]);
    clientUpsert.mockResolvedValue({ id: "client_2" });
    externalClientUpdate.mockResolvedValue({});

    const response = await POST(postRequest({ clientIds: ["xero-2"] }), routeContext());
    const body = await response.json();

    expect(response.status).toBe(200);
    expect(body.imported).toBe(1);
    expect(clientUpsert).toHaveBeenCalledWith(
      expect.objectContaining({
        where: {
          workspaceId: null,
          userId_email: {
            userId: "user_1",
            email: "ext-integration_1-xero-2@client.invalid",
          },
        },
      }),
    );
  });

  it("re-links an external client whose Client was deleted instead of leaving it orphaned", async () => {
    externalClientFindMany.mockResolvedValue([
      {
        id: "ext_1",
        externalId: "xero-1",
        name: "Jane Doe",
        email: "jane@example.com",
        phone: "0400000000",
        address: "1 Test St",
        contactId: "client_deleted",
      },
    ]);
    clientFindFirst.mockResolvedValue(null); // stale link — Client no longer exists
    clientUpsert.mockResolvedValue({ id: "client_new" });
    externalClientUpdate.mockResolvedValue({});

    const response = await POST(postRequest({ clientIds: ["xero-1"] }), routeContext());
    const body = await response.json();

    expect(response.status).toBe(200);
    expect(body.imported).toBe(1);
    expect(clientUpsert).toHaveBeenCalledTimes(1);
    expect(externalClientUpdate).toHaveBeenCalledWith({
      where: { id: "ext_1", integrationId: "integration_1" },
      data: { contactId: "client_new" },
    });
  });

  it("does not NULL a user's curated phone/address when the imported external lacks them", async () => {
    // Adopting a pre-existing same-email Client the user created: the provider
    // record has no phone/address. The update payload must send `undefined`
    // (Prisma: "leave unchanged"), never null, so curated data is preserved.
    externalClientFindMany.mockResolvedValue([
      {
        id: "ext_3",
        externalId: "xero-3",
        name: "Jane Doe",
        email: "jane@example.com",
        phone: null,
        address: null,
        contactId: null,
      },
    ]);
    clientUpsert.mockResolvedValue({ id: "client_existing" });
    externalClientUpdate.mockResolvedValue({});

    const response = await POST(postRequest({ clientIds: ["xero-3"] }), routeContext());
    const body = await response.json();

    expect(response.status).toBe(200);
    expect(body.imported).toBe(1);

    const upsertArg = clientUpsert.mock.calls[0][0];
    expect(upsertArg.update).toEqual({
      name: "Jane Doe",
      phone: undefined,
      address: undefined,
    });
    // Explicit guard against the regression: null would overwrite the field.
    expect(upsertArg.update.phone).not.toBeNull();
    expect(upsertArg.update.address).not.toBeNull();
  });

  it("still refreshes phone/address in the update branch when the external supplies them", async () => {
    externalClientFindMany.mockResolvedValue([
      {
        id: "ext_4",
        externalId: "xero-4",
        name: "Acme Restorations",
        email: "acme@example.com",
        phone: "0411111111",
        address: "9 New Rd",
        contactId: null,
      },
    ]);
    clientUpsert.mockResolvedValue({ id: "client_acme" });
    externalClientUpdate.mockResolvedValue({});

    const response = await POST(postRequest({ clientIds: ["xero-4"] }), routeContext());
    await response.json();

    const upsertArg = clientUpsert.mock.calls[0][0];
    expect(upsertArg.update).toEqual({
      name: "Acme Restorations",
      phone: "0411111111",
      address: "9 New Rd",
    });
  });

  it("persists the selected workspace and scopes linked-contact reuse and email upserts", async () => {
    checkIntegrationAccess.mockResolvedValue({ isAllowed: true, foundingTrialWorkspaceId: "workspace-a" });
    integrationFindFirst.mockResolvedValue({ id: "integration_1", workspaceId: "workspace-a" });
    externalClientFindMany.mockResolvedValue([{ id: "ext_a", externalId: "contact-a", name: "Scoped Contact",
      email: "shared@example.com", phone: null, address: null, contactId: "foreign-contact" }]);
    clientFindFirst.mockResolvedValue(null);
    clientUpsert.mockResolvedValue({ id: "contact-a" });
    externalClientUpdate.mockResolvedValue({});

    const response = await POST(postRequest({ clientIds: ["contact-a"] }), routeContext());
    expect(response.status).toBe(200);
    expect(clientFindFirst).toHaveBeenCalledWith({
      where: { id: "foreign-contact", userId: "user_1", workspaceId: "workspace-a" }, select: { id: true },
    });
    expect(clientUpsert).toHaveBeenCalledWith(expect.objectContaining({
      where: { userId_email: { userId: "user_1", email: "shared@example.com" }, workspaceId: "workspace-a" },
      create: expect.objectContaining({ userId: "user_1", workspaceId: "workspace-a" }),
    }));
    expect(externalClientUpdate).toHaveBeenCalledWith({
      where: { id: "ext_a", integrationId: "integration_1" }, data: { contactId: "contact-a" },
    });
  });

  it("adopts the person's own client, however its email was capitalised", async () => {
    integrationFindFirst.mockResolvedValue({ id: "integration_1", workspaceId: "workspace-a" });
    externalClientFindMany.mockResolvedValue([{ id: "ext_a", externalId: "contact-a", name: "Pat",
      email: "Pat@Example.com", phone: null, address: null, contactId: null }]);
    heldByEmail.mockResolvedValue([{ id: "own", email: "pat@example.com", workspaceId: null, createdAt: new Date() }]);
    clientUpsert.mockResolvedValue({ id: "own" });

    expect((await POST(postRequest({ clientIds: ["contact-a"] }), routeContext())).status).toBe(200);
    expect(clientUpdate).toHaveBeenCalledWith({
      where: { id: "own", userId: "user_1" }, data: { workspaceId: "workspace-a" },
    });
    expect(clientUpsert.mock.calls[0][0].where).toEqual({
      userId_email: { userId: "user_1", email: "pat@example.com" }, workspaceId: "workspace-a",
    });
  });

  it("leaves a client another connection imported where it is", async () => {
    integrationFindFirst.mockResolvedValue({ id: "integration_1", workspaceId: "workspace-a" });
    externalClientFindMany.mockResolvedValue([{ id: "ext_a", externalId: "contact-a", name: "Pat",
      email: "pat@example.com", phone: null, address: null, contactId: null }]);
    heldByEmail.mockResolvedValue([{ id: "own", email: "pat@example.com", workspaceId: null, createdAt: new Date() }]);
    externalClientFindFirst.mockResolvedValue({ id: "ext_personal" });

    expect((await POST(postRequest({ clientIds: ["contact-a"] }), routeContext())).status).toBe(422);
    expect(clientUpdate).not.toHaveBeenCalled();
    expect(clientUpsert).not.toHaveBeenCalled();
  });

  it("never updates a client whose stored email is not the imported one", async () => {
    externalClientFindMany.mockResolvedValue([{ id: "ext_a", externalId: "contact-a", name: "Kim",
      email: "kim@example.com", phone: null, address: null, contactId: null }]);
    heldByEmail.mockResolvedValue([{ id: "other", email: "\u212Aim@example.com", workspaceId: null, createdAt: new Date() }]);

    expect((await POST(postRequest({ clientIds: ["contact-a"] }), routeContext())).status).toBe(422);
    expect(clientUpsert).not.toHaveBeenCalled();
  });

  it("fails closed when a same-email Client exists in another workspace", async () => {
    integrationFindFirst.mockResolvedValue({ id: "integration_1", workspaceId: "workspace-a" });
    externalClientFindMany.mockResolvedValue([{ id: "ext_a", externalId: "contact-a", name: "Foreign Collision",
      email: "shared@example.com", phone: null, address: null, contactId: null }]);
    heldByEmail.mockResolvedValue([{ id: "b", email: "shared@example.com", workspaceId: "workspace-b", createdAt: new Date() }]);

    const response = await POST(postRequest({ clientIds: ["contact-a"] }), routeContext());
    expect(response.status).toBe(422);
    expect((await response.json()).imported).toBe(0);
    expect(clientUpsert).not.toHaveBeenCalled();
    expect(externalClientUpdate).not.toHaveBeenCalled();
  });

  it("answers 422, success: false when every client fails to import (RA-7663)", async () => {
    externalClientFindMany.mockResolvedValue([
      {
        id: "ext_9",
        externalId: "xero-9",
        name: "Rejected Client",
        email: "rejected@example.com",
        phone: null,
        address: null,
        contactId: null,
      },
    ]);
    clientUpsert.mockRejectedValue(new Error("rejected by the database"));

    const response = await POST(
      postRequest({ clientIds: ["xero-9"] }),
      routeContext(),
    );
    const body = await response.json();

    expect(response.status).toBe(422);
    expect(body.success).toBe(false);
    expect(body.imported).toBe(0);
    expect(body.failed).toBe(1);
    expect(body.errors).toEqual([{ id: "xero-9", error: expect.any(String) }]);
  });
});

// These tests cover route policy/import behaviour; provider identity has dedicated real-service regressions.
vi.mock("@/lib/services/integrations/select-oauth", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/services/integrations/select-oauth")>();
  return { ...actual, selectOAuthIntegration: vi.fn(async (input: { prisma: any; userId: string; provider: string; requireReady?: boolean }) => {
    const row = await input.prisma.integration.findFirst({ where: { userId: input.userId, provider: input.provider,
      ...(input.requireReady ? { status: { in: ["CONNECTED", "ERROR", "SYNCING"] } } : {}) } });
    return row ? { ok: true, data: row } : { ok: false, reason: "NOT_FOUND" };
  }) };
});
