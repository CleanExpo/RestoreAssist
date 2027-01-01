import { beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";

const getServerSession = vi.fn();
const checkIntegrationAccess = vi.fn();
const integrationFindFirst = vi.fn();
const externalClientFindMany = vi.fn();
const clientFindFirst = vi.fn();
const clientCreate = vi.fn();
const clientUpdate = vi.fn();
const otherLink = vi.fn();
const externalClientUpdate = vi.fn();
const connected = vi.hoisted(() => ({
  id: "integration_1",
  provider: "XERO",
  status: "CONNECTED",
  userId: "user_1",
  workspaceId: null as string | null,
}));

vi.mock("@/lib/auth/own-records", () =>
  import("@/lib/auth/__tests__/helpers/own-records-current-member"),
);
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
vi.mock("@/lib/prisma", () => {
  const db = {
    $transaction: (save: (tx: unknown) => unknown) => save(db),
    // The client held is the one the last look found, with the email it has.
    $queryRaw: vi.fn(async (query: { sql: string }) => {
      // Held as it was when the import began.
      if (query.sql.includes('"Integration"')) return [connected];
      // The database test covers the jobs that were waiting for a client.
      if (query.sql.includes("ExternalJob")) return [];
      if (query.sql.includes("DISTINCT")) {
        const other = await otherLink();
        return other ? [other] : [];
      }
      const found = await clientFindFirst.mock.results.at(-1)?.value;
      const asked = clientFindFirst.mock.calls.at(-1)?.[0] as { where: { email?: unknown } };
      return found ? [{ name: "", ...found, email: asked.where.email }] : [];
    }),
    integration: {
      findFirst: (...args: unknown[]) => integrationFindFirst(...args),
    },
    externalClient: {
      // Nobody else is linked to a client found by a made-up email.
      findFirst: async () => null,
      // Asked for by client, it is who else is linked to them already.
      findMany: (...args: unknown[]) => externalClientFindMany(...args),
      update: (...args: unknown[]) => externalClientUpdate(...args),
      // Read again as it is saved: the same row the list gave.
      findUniqueOrThrow: async (args: { where: { id: string } }) => {
        const rows = await externalClientFindMany.mock.results[0].value;
        const row = rows.find((one: { id: string }) => one.id === args.where.id);
        return row && { lastSyncedAt: new Date(), ...row };
      },
    },
    client: {
      findFirst: (...args: unknown[]) => clientFindFirst(...args),
      findMany: async ({ where }: { where: { OR: Array<{ email: { equals?: string } }> } }) => {
        const { OR, ...rest } = where;
        // Escaped for the database, which would read "_" as any letter.
        const email = OR[0].email.equals!.replace(/\\(.)/g, "$1");
        const found = await clientFindFirst({ where: { ...rest, email } });
        return found ? [{ email, ...found }] : [];
      },
      create: (...args: unknown[]) => clientCreate(...args),
      updateMany: (...args: unknown[]) => clientUpdate(...args),
    },
    $executeRaw: vi.fn(async () => 1),
  };
  return { prisma: db };
});

import { POST } from "../route";

/** What a page sends: each record with the row it was shown on. */
async function postRequest(body: unknown) {
  const listed: Array<{ id: string; externalId: string }> =
    (await externalClientFindMany.getMockImplementation()?.()) ?? [];
  const rows = Object.fromEntries(listed.map((row) => [row.externalId, row.id]));
  return new NextRequest(
    "http://localhost/api/integrations/oauth/xero/clients",
    {
      method: "POST",
      body: JSON.stringify({ rows, ...(body as object) }),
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
  clientCreate.mockReset();
  clientUpdate.mockReset();
  otherLink.mockReset().mockResolvedValue(null);
  externalClientUpdate.mockReset().mockResolvedValue({ count: 1 });

  getServerSession.mockResolvedValue({ user: { id: "user_1" } });
  checkIntegrationAccess.mockResolvedValue({ isAllowed: true });
  connected.workspaceId = null;
  integrationFindFirst.mockResolvedValue(connected);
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
    clientCreate.mockResolvedValue({ id: "client_1" });

    const response = await POST(await postRequest({ clientIds: ["xero-1"] }), routeContext());
    const body = await response.json();

    expect(response.status).toBe(200);
    expect(body.imported).toBe(1);
    expect(body.errors).toEqual([]);

    expect(clientCreate).toHaveBeenCalledTimes(1);
    expect(clientCreate.mock.calls[0][0].data).toMatchObject({
      userId: "user_1",
      workspaceId: null,
      email: "jane@example.com",
    });

    // Link is written back onto ExternalClient.contactId (no `as any` needed).
    expect(externalClientUpdate).toHaveBeenCalledWith({
      where: { id: "ext_1", integrationId: "integration_1" },
      data: { contactId: "client_1" },
      select: { id: true },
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

    const response = await POST(await postRequest({ clientIds: ["xero-1"] }), routeContext());
    const body = await response.json();

    expect(response.status).toBe(200);
    expect(body.imported).toBe(1);
    expect(clientCreate).not.toHaveBeenCalled();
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
        return { id: "client_legacy", name: "No Email Co", email: legacyEmail, workspaceId: null };
      }
      if (emailFilter === legacyEmail) {
        return { id: "client_legacy", name: "No Email Co", workspaceId: null, phone: null, address: null };
      }
      return null;
    });
    clientCreate.mockResolvedValue({ id: "client_legacy" });

    const response = await POST(await postRequest({ clientIds: ["xero-2"] }), routeContext());
    const body = await response.json();

    expect(response.status).toBe(200);
    expect(body.imported).toBe(1);
    expect(clientCreate).not.toHaveBeenCalled();
    expect(externalClientUpdate).toHaveBeenCalledWith({
      where: { id: "ext_2", integrationId: "integration_1" },
      data: { contactId: "client_legacy" },
      select: { id: true },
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
    clientCreate.mockResolvedValue({ id: "client_2" });

    const response = await POST(await postRequest({ clientIds: ["xero-2"] }), routeContext());
    const body = await response.json();

    expect(response.status).toBe(200);
    expect(body.imported).toBe(1);
    expect(clientCreate.mock.calls[0][0].data.email).toBe(
      "ext-ext_2@client.invalid",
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
    clientCreate.mockResolvedValue({ id: "client_new" });

    const response = await POST(await postRequest({ clientIds: ["xero-1"] }), routeContext());
    const body = await response.json();

    expect(response.status).toBe(200);
    expect(body.imported).toBe(1);
    expect(clientCreate).toHaveBeenCalledTimes(1);
    expect(externalClientUpdate).toHaveBeenCalledWith({
      where: { id: "ext_1", integrationId: "integration_1" },
      data: { contactId: "client_new" },
      select: { id: true },
    });
  });

  const existing = (extra: object) =>
    clientFindFirst.mockResolvedValue({
      id: "client_existing",
      name: "Acme Pty Ltd",
      workspaceId: null,
      phone: null,
      address: null,
      ...extra,
    });
  const incoming = {
    id: "ext_4",
    externalId: "xero-4",
    name: "ACME PTY LTD",
    email: "acme@example.com",
    phone: "0411111111",
    address: "9 New Rd",
    contactId: null,
  };

  it("keeps the name, phone and address of a client already in RestoreAssist", async () => {
    externalClientFindMany.mockResolvedValue([incoming]);
    existing({ phone: "0400000000", address: "1 Curated St" });
    const response = await POST(await postRequest({ clientIds: ["xero-4"] }), routeContext());
    expect((await response.json()).imported).toBe(1);
    // Every write is to a blank detail only; the database test proves it.
    for (const [{ where }] of clientUpdate.mock.calls) {
      expect(where.OR).toHaveLength(2);
    }
    expect(clientCreate).not.toHaveBeenCalled();
    expect(externalClientUpdate.mock.calls[0][0].data).toEqual({ contactId: "client_existing" });
  });

  it("fills in only what that client has empty", async () => {
    externalClientFindMany.mockResolvedValue([incoming]);
    existing({ phone: "0400000000" });
    await POST(await postRequest({ clientIds: ["xero-4"] }), routeContext());
    expect(clientUpdate.mock.calls.map(([call]) => call)).toEqual([
      {
        where: { id: "client_existing", OR: [{ phone: null }, { phone: "" }] },
        data: { phone: "0411111111" },
      },
      {
        where: { id: "client_existing", OR: [{ address: null }, { address: "" }] },
        data: { address: "9 New Rd" },
      },
    ]);
  });

  it("writes nothing over that client when the other system has no phone or address", async () => {
    externalClientFindMany.mockResolvedValue([{ ...incoming, phone: null, address: null }]);
    existing({ phone: "0400000000", address: "1 Curated St" });
    const response = await POST(await postRequest({ clientIds: ["xero-4"] }), routeContext());
    expect((await response.json()).imported).toBe(1);
    expect(clientUpdate).not.toHaveBeenCalled();
  });

  it("reports a second person on the same mailbox instead of folding them into the first", async () => {
    externalClientFindMany.mockResolvedValue([incoming]);
    existing({});
    otherLink.mockResolvedValue({ name: "Jane Doe" });
    const response = await POST(await postRequest({ clientIds: ["xero-4"] }), routeContext());
    const body = await response.json();
    expect(response.status).toBe(422);
    expect(body.errors).toEqual([
      {
        id: "xero-4",
        error: expect.stringContaining("Jane Doe"),
        match: {
          clientId: "client_existing",
          name: expect.stringContaining("Jane Doe"),
          incoming: expect.any(String),
          proof: expect.any(String),
        },
      },
    ]);
    expect(clientUpdate).not.toHaveBeenCalled();
    expect(externalClientUpdate).not.toHaveBeenCalled();
  });

  it.each(["null", "[]", '"text"', "{ not json"])(
    "answers 400 to a body that is not an object (%s)",
    async (body) => {
      const request = new NextRequest(
        "http://localhost/api/integrations/oauth/xero/clients",
        { method: "POST", body },
      );
      expect((await POST(request, routeContext())).status).toBe(400);
    },
  );

  it("refuses ids that are not text", async () => {
    const response = await POST(await postRequest({ clientIds: [{ contains: "" }] }), routeContext());
    expect(response.status).toBe(400);
    expect(externalClientFindMany).not.toHaveBeenCalled();
  });

  it("persists the selected workspace and scopes linked-contact reuse and email upserts", async () => {
    checkIntegrationAccess.mockResolvedValue({ isAllowed: true, foundingTrialWorkspaceId: "workspace-a" });
    connected.workspaceId = "workspace-a";
    externalClientFindMany.mockResolvedValue([{ id: "ext_a", externalId: "contact-a", name: "Scoped Contact",
      email: "shared@example.com", phone: null, address: null, contactId: "foreign-contact" }]);
    clientFindFirst.mockResolvedValue(null);
    clientCreate.mockResolvedValue({ id: "contact-a" });

    const response = await POST(await postRequest({ clientIds: ["contact-a"] }), routeContext());
    expect(response.status).toBe(200);
    expect(clientFindFirst).toHaveBeenCalledWith({
      where: { id: "foreign-contact", userId: "user_1", workspaceId: "workspace-a" }, select: { id: true },
    });
    expect(clientCreate.mock.calls[0][0].data).toMatchObject({
      userId: "user_1", workspaceId: "workspace-a", email: "shared@example.com",
    });
    expect(externalClientUpdate).toHaveBeenCalledWith({
      where: { id: "ext_a", integrationId: "integration_1" }, data: { contactId: "contact-a" }, select: { id: true },
    });
  });

  it("fails closed when a same-email Client exists in another workspace", async () => {
    connected.workspaceId = "workspace-a";
    externalClientFindMany.mockResolvedValue([{ id: "ext_a", externalId: "contact-a", name: "Foreign Collision",
      email: "shared@example.com", phone: null, address: null, contactId: null }]);
    clientFindFirst.mockResolvedValue({ workspaceId: "workspace-b" });

    const response = await POST(await postRequest({ clientIds: ["contact-a"] }), routeContext());
    expect(response.status).toBe(422);
    expect((await response.json()).imported).toBe(0);
    expect(clientFindFirst).toHaveBeenCalledWith({
      where: { userId: "user_1", email: "shared@example.com" },
    });
    expect(clientCreate).not.toHaveBeenCalled();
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
    clientCreate.mockRejectedValue(new Error("rejected by the database"));

    const response = await POST(
      await postRequest({ clientIds: ["xero-9"] }),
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
