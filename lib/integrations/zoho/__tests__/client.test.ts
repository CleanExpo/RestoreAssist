/**
 * Zoho token refresh and CRM calls. The JSON fixtures follow Zoho's published
 * token and v6 record envelopes. They are not a live tenant capture.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({ row: {} as Record<string, unknown> }));
const { externalUpsert, externalFind, clientFind, clientCreate } = vi.hoisted(() => ({
  externalUpsert: vi.fn(),
  externalFind: vi.fn(),
  clientFind: vi.fn(),
  clientCreate: vi.fn(),
}));

vi.mock("@/lib/prisma", () => {
  const prisma = {
    $transaction: (save: (tx: unknown) => unknown) => save(prisma),
    $executeRaw: vi.fn(async () => 1),
    $queryRaw: vi.fn(async (query: { sql: string }) =>
      query.sql.includes('"Integration"')
        ? [{ ...state.row }]
        : query.sql.includes('"Client"')
          ? [{ id: "client-1", email: "one@example.com", name: "One" }]
          : [],
    ),
    user: { findUnique: vi.fn(async () => null) },
    integration: {
      findUnique: vi.fn(async ({ select }: { select?: Record<string, boolean> }) =>
        select
          ? Object.fromEntries(Object.keys(select).map((key) => [key, state.row[key]]))
          : state.row,
      ),
      findUniqueOrThrow: vi.fn(async () => state.row),
      update: vi.fn(async ({ data }: { data: Record<string, unknown> }) => Object.assign(state.row, data)),
      updateMany: vi.fn(async ({ data }: { data: Record<string, unknown> }) => {
        Object.assign(state.row, data);
        return { count: 1 };
      }),
    },
    externalClient: { upsert: externalUpsert, findUnique: externalFind, findMany: vi.fn(async () => []) },
    integrationSyncLog: { create: vi.fn(), findFirst: vi.fn(async () => null) },
    client: {
      findFirst: clientFind,
      findMany: vi.fn(async () => []),
      updateMany: vi.fn(async () => ({ count: 0 })),
      create: clientCreate,
    },
  };
  return { prisma };
});
vi.mock("@/lib/credential-vault", () => ({
  decrypt: (value: string) => value.replace(/^encrypted:/, ""),
  encrypt: (value: string) => `encrypted:${value}`,
}));
vi.mock("@/lib/integrations/dev-mode", () => ({
  isIntegrationDevMode: () => false,
  MOCK_CREDENTIALS: {},
}));

import { ZohoClient } from "../client";

const SECRET_REFRESH = "1000.secret-refresh";
const SECRET_ACCESS = "1000.secret-access";

function genuine() {
  return {
    id: "zoho-1",
    userId: "owner-1",
    provider: "ZOHO",
    name: "Zoho CRM",
    icon: "/integrations/zoho-logo.svg",
    config: null,
    status: "CONNECTED",
    tenantId: "https://www.zohoapis.com.au",
    realmId: null,
    companyId: "AU",
    tokenExpiresAt: new Date("2099-01-01T00:00:00.000Z"),
    accessToken: `encrypted:${SECRET_ACCESS}`,
    refreshToken: `encrypted:${SECRET_REFRESH}`,
  };
}

beforeEach(() => {
  state.row = genuine();
  vi.stubEnv("ZOHO_CLIENT_ID", "synthetic-zoho-client");
  vi.stubEnv("ZOHO_CLIENT_SECRET", "synthetic-zoho-secret");
  vi.spyOn(console, "error").mockImplementation(() => {});
  vi.spyOn(console, "log").mockImplementation(() => {});
  vi.spyOn(console, "warn").mockImplementation(() => {});
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("Zoho token refresh", () => {
  it("posts to the Australian accounts host and keeps the existing refresh token", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () =>
        new Response(
          JSON.stringify({
            access_token: "1000.new-access",
            expires_in: 3600,
            api_domain: "https://www.zohoapis.com.au",
            token_type: "Bearer",
          }),
          { status: 200 },
        ),
      ),
    );
    await new ZohoClient("zoho-1").refreshAccessToken();
    const [url, init] = vi.mocked(fetch).mock.calls[0];
    expect(String(url)).toBe("https://accounts.zoho.com.au/oauth/v2/token");
    const body = String(init?.body);
    expect(body).toContain("grant_type=refresh_token");
    expect(body).toContain(encodeURIComponent(SECRET_REFRESH));
    expect(state.row.accessToken).toBe("encrypted:1000.new-access");
    expect(state.row.refreshToken).toBe(`encrypted:${SECRET_REFRESH}`);
    expect(state.row.status).toBe("CONNECTED");
    const logged = vi.mocked(console.error).mock.calls.flat().join(" ");
    expect(logged).not.toContain(SECRET_REFRESH);
    expect(logged).not.toContain("1000.new-access");
  });

  it("disconnects on invalid_grant and does not log the refresh token", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response(JSON.stringify({ error: "invalid_grant" }), { status: 400 })),
    );
    await expect(new ZohoClient("zoho-1").refreshAccessToken()).rejects.toThrow(
      /token refresh was rejected/i,
    );
    expect(state.row.status).toBe("DISCONNECTED");
    expect(state.row.accessToken).toBeNull();
    expect(state.row.refreshToken).toBeNull();
    const logged = [
      ...vi.mocked(console.error).mock.calls,
      ...vi.mocked(console.log).mock.calls,
    ]
      .flat()
      .join(" ");
    expect(logged).not.toContain(SECRET_REFRESH);
    expect(logged).not.toContain(SECRET_ACCESS);
  });

  it("uses the European accounts host when the stored API domain is Europe", async () => {
    state.row = { ...genuine(), tenantId: "https://www.zohoapis.eu", companyId: "AU" };
    vi.stubGlobal(
      "fetch",
      vi.fn(async () =>
        new Response(JSON.stringify({ access_token: "1000.eu-access", expires_in: 3600 }), { status: 200 }),
      ),
    );
    await new ZohoClient("zoho-1").refreshAccessToken();
    expect(String(vi.mocked(fetch).mock.calls[0][0])).toBe("https://accounts.zoho.eu/oauth/v2/token");
  });
});

describe("Zoho CRM reads and upserts", () => {
  it("pulls contacts from the allowlisted API domain and keeps one row per id", async () => {
    const contact = {
      id: "554023000000527002",
      First_Name: "Pat",
      Last_Name: "Nguyen",
      Full_Name: "Pat Nguyen",
      Email: "pat@example.com",
      Phone: "0290000000",
    };
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string) => {
        if (String(url).includes("/Contacts")) {
          return new Response(
            JSON.stringify({ data: [contact], info: { more_records: false, count: 1, page: 1, per_page: 200 } }),
            { status: 200 },
          );
        }
        return new Response(null, { status: 204 });
      }),
    );
    const client = new ZohoClient("zoho-1");
    const first = await client.fetchClients();
    const second = await client.fetchClients();
    const ids = new Set([...first, ...second].map((row) => row.externalId));
    expect(ids).toEqual(new Set(["contact:554023000000527002"]));
    const [url, init] = vi.mocked(fetch).mock.calls[0];
    expect(String(url)).toContain("https://www.zohoapis.com.au/crm/v6/Contacts?");
    expect(String(url)).toContain("fields=");
    expect(new Headers(init?.headers).get("Authorization")).toBe(`Zoho-oauthtoken ${SECRET_ACCESS}`);
    const logged = vi.mocked(console.error).mock.calls.flat().join(" ");
    expect(logged).not.toContain(SECRET_ACCESS);
  });

  /** Contacts answered by position; every other module is empty. */
  const listContacts = (answer: (position: string) => object) =>
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string) => {
        const { pathname, searchParams } = new URL(String(url));
        if (!pathname.endsWith("/Contacts")) return new Response(null, { status: 204 });
        expect(searchParams.has("page") && searchParams.has("page_token")).toBe(false);
        return new Response(
          JSON.stringify(answer(searchParams.get("page_token") ?? searchParams.get("page")!)),
          { status: 200 },
        );
      }),
    );
  const row = (n: number | string) => ({ id: `90000${n}`, Last_Name: `Mock ${n}` });
  const names = async () =>
    (await new ZohoClient("zoho-1").fetchClients()).map((c) => c.externalId);

  it("follows Zoho's page tokens and returns every record once, in order", async () => {
    const pages: Record<string, object> = {
      "1": { data: [row(1), row(2)], info: { more_records: true, next_page_token: "t2" } },
      // Record 2 moved down a page while the list was being read.
      t2: { data: [row(2), row(3)], info: { more_records: true, next_page_token: "t3" } },
      t3: { data: [row(4)], info: { more_records: false } },
    };
    listContacts((position) => pages[position]);
    expect(await names()).toEqual([1, 2, 3, 4].map((n) => `contact:90000${n}`));
    expect(await names()).toEqual([1, 2, 3, 4].map((n) => `contact:90000${n}`));
  });

  it("stops when Zoho hands back a page token from any earlier page", async () => {
    let n = 0;
    listContacts((position) => ({
      data: [row(++n)],
      info: { more_records: true, next_page_token: position === "t2" ? "t3" : "t2" },
    }));
    await expect(names()).rejects.toThrow("did not move past page 3");
  });

  it("stops when a page brings nothing new, whatever its token says", async () => {
    let n = 0;
    listContacts(() => ({
      data: [row(1)],
      info: { more_records: true, next_page_token: `t${++n}` },
    }));
    await expect(names()).rejects.toThrow("did not move past page 2");
  });

  it("stops when the last page is one it gave before", async () => {
    listContacts((position) => ({
      data: [row(1)],
      info: position === "t2" ? { more_records: false } : { more_records: true, next_page_token: "t2" },
    }));
    await expect(names()).rejects.toThrow("did not move past page 2");
  });

  it("stops when Zoho gives another page than the one asked for", async () => {
    listContacts((position) => ({
      data: [row(position)],
      info: { more_records: position === "1", page: position === "1" ? 1 : 3 },
    }));
    await expect(names()).rejects.toThrow("gave page 3 for page 2");
  });

  it("does not ask past 2,000 records by page number", async () => {
    listContacts((position) => ({ data: [row(`-${position}`)], info: { more_records: true } }));
    await expect(names()).rejects.toThrow("no way past page 10");
    expect(fetch).toHaveBeenCalledTimes(10);
  });

  it.each([{ info: { more_records: true } }, { info: {} }, { unexpected: [] }])(
    "fails a list that is not a list of records (%o)",
    async (body) => {
      listContacts(() => body);
      await expect(names()).rejects.toThrow("not a record list");
    },
  );

  it.each([
    ["a row that is not a record", { data: [row(1), "row"], info: { more_records: false } }],
    ["a row without an id", { data: [row(1), { Email: "a@example.com" }], info: { more_records: false } }],
    ["no word on whether there is more", { data: [row(1)], info: {} }],
    ["a word that is not yes or no", { data: [row(1)], info: { more_records: "true" } }],
    ["a bare list", [row(1)]],
  ])("does not pass off part of a list as all of it: %s", async (_, body) => {
    listContacts(() => body as never);
    await expect(names()).rejects.toThrow("on page 1");
  });

  it.each([
    ["nothing at all", ""],
    ["null", "null"],
    ["a count that is not how many it gave", JSON.stringify({ data: [row(1)], info: { more_records: false, count: 2 } })],
    ["records and no count of them", JSON.stringify({ data: [], info: { more_records: false, count: 3 } })],
  ])("does not take an answer of %s for a list", async (_, body) => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string) =>
        String(url).includes("/Contacts")
          ? new Response(body, { status: 200 })
          : new Response(null, { status: 204 }),
      ),
    );
    await expect(names()).rejects.toThrow();
  });

  it("does not take nothing for the page after one that promised more", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string) =>
        String(url).includes("/Contacts?") && !String(url).includes("page_token")
          ? new Response(
              JSON.stringify({ data: [row(1)], info: { more_records: true, next_page_token: "t2" } }),
              { status: 200 },
            )
          : new Response(null, { status: 204 }),
      ),
    );
    await expect(names()).rejects.toThrow("promised more");
  });

  it("knows a record by its id without the spaces around it", async () => {
    listContacts(() => ({
      data: [{ ...row(1), id: " 900001 " }, row(1)],
      info: { more_records: false },
    }));
    expect(await names()).toEqual(["contact:900001"]);
  });

  it("upserts a contact and returns the Zoho record id", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () =>
        new Response(
          JSON.stringify({
            data: [{
              code: "SUCCESS",
              status: "success",
              message: "record updated",
              details: { id: "554023000000527002" },
            }],
          }),
          { status: 200 },
        ),
      ),
    );
    const id = await new ZohoClient("zoho-1").upsertRecord("Contacts", {
      data: [{ Last_Name: "Nguyen", Email: "pat@example.com" }],
      duplicate_check_fields: ["Email"],
    });
    expect(id).toBe("554023000000527002");
    const [url, init] = vi.mocked(fetch).mock.calls[0];
    expect(String(url)).toBe("https://www.zohoapis.com.au/crm/v6/Contacts/upsert");
    const sent = JSON.parse(String(init?.body));
    expect(sent.duplicate_check_fields).toEqual(["Email"]);
    expect(sent.data[0].Email).toBe("pat@example.com");
    expect(JSON.stringify(sent)).not.toContain(SECRET_ACCESS);
  });

  it("puts a synced client in the connection's workspace, and keeps a link when the email goes", async () => {
    state.row = { ...genuine(), workspaceId: "ws-1" };
    externalUpsert.mockReset().mockResolvedValue({ contactId: "client-1" });
    externalFind.mockReset().mockResolvedValue(null);
    clientFind.mockReset().mockResolvedValue(null);
    clientCreate.mockReset().mockResolvedValue({ id: "client-1" });
    let email: string | undefined = "one@example.com";
    listContacts(() => ({ data: [{ ...row(1), Email: email }], info: { more_records: false } }));
    await new ZohoClient("zoho-1").syncClients();
    expect(clientCreate.mock.calls[0][0].data).toMatchObject({ userId: "owner-1", workspaceId: "ws-1" });
    expect(externalUpsert.mock.calls[0][0].update.contactId).toBe("client-1");

    // Linked by now, and then the email is taken off in Zoho.
    externalFind.mockResolvedValue({ contactId: "client-1", name: "One", lastSyncedAt: new Date(0) });
    clientFind.mockResolvedValue({ id: "client-1" });
    email = undefined;
    externalUpsert.mockClear();
    await new ZohoClient("zoho-1").syncClients();
    expect(externalUpsert.mock.calls[0][0].update).toMatchObject({ email: null, contactId: "client-1" });
    expect(clientCreate).toHaveBeenCalledTimes(1);
  });

  it("does not take a promised page with nothing on it for the end of the list", async () => {
    listContacts((page) =>
      page === "1"
        ? { data: [row(1)], info: { more_records: true } }
        : { data: [], info: { count: 0, more_records: false } },
    );
    await expect(new ZohoClient("zoho-1").fetchClients()).rejects.toThrow(/gave none/);
    listContacts(() => ({ data: [row(1)], info: { count: "5", more_records: false } }));
    await expect(new ZohoClient("zoho-1").fetchClients()).rejects.toThrow(/count/);
  });

  it("refuses an api_domain that is not a Zoho host", async () => {
    state.row = { ...genuine(), tenantId: "https://evil.example" };
    vi.stubGlobal("fetch", vi.fn(async () => new Response(null, { status: 204 })));
    await new ZohoClient("zoho-1").fetchClients();
    for (const [url] of vi.mocked(fetch).mock.calls) {
      expect(String(url).startsWith("https://www.zohoapis.com.au/")).toBe(true);
    }
  });
});
