/** A list from another system is read to its end, or not at all. */
import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("@/lib/prisma", () => ({
  prisma: { integration: { findUnique: async () => ({ realmId: "realm" }) } },
}));
vi.mock("@/lib/integrations/oauth-handler", async (load) => ({
  ...(await load<typeof import("../oauth-handler")>()),
  assertOAuthIntegration: vi.fn(),
  logSync: vi.fn(),
}));
vi.mock("@/lib/integrations/dev-mode", () => ({
  isIntegrationDevMode: () => false,
  MOCK_CREDENTIALS: {},
}));

import { AscoraClient } from "../ascora/client";
import { MYOBClient } from "../myob/client";
import { logSync } from "../oauth-handler";
import { QuickBooksClient } from "../quickbooks/client";
import { ServiceM8Client } from "../servicem8/client";

afterEach(() => vi.restoreAllMocks());

/** The client, answering each address it asks for. */
function answering<T extends object>(client: T, answer: (path: string) => unknown) {
  const asked: string[] = [];
  vi.spyOn(client as { makeRequest(path: string): Promise<unknown> }, "makeRequest").mockImplementation(
    async (path) => {
      asked.push(path);
      return answer(path);
    },
  );
  return { client, asked };
}
const ids = (rows: Array<{ externalId: string }>) => rows.map((row) => row.externalId);

describe("MYOB", () => {
  const HOST = "https://elsewhere.example/file/Contact/Customer";
  it("follows the link to each next page, on the company file only", async () => {
    const pages: Record<string, object> = {
      "/Contact/Customer": { Items: [{ UID: "a" }, { UID: "b" }], NextPageLink: `${HOST}?$top=2&$skip=2` },
      "/Contact/Customer?$top=2&$skip=2": { Items: [{ UID: "b" }, { UID: "c" }], NextPageLink: null },
    };
    const { client, asked } = answering(new MYOBClient("i"), (path) => pages[path]);
    expect(ids(await client.fetchClients())).toEqual(["a", "b", "c"]);
    expect(asked).toEqual(Object.keys(pages));
  });
  it("reads every page of the jobs", async () => {
    const { client } = answering(new MYOBClient("i"), (path) =>
      path.includes("skip")
        ? { Items: [{ UID: "2", Name: "Two" }] }
        : { Items: [{ UID: "1", Name: "One" }], NextPageLink: `${HOST}?$skip=1` },
    );
    expect(ids(await client.fetchJobs())).toEqual(["1", "2"]);
  });
  it.each([
    ["a link back to a page it gave", { Items: [], NextPageLink: `${HOST}?$skip=1` }],
    ["a link with no place in it", { Items: [], NextPageLink: HOST }],
    ["no list", {}],
  ])("fails on %s", async (_, body) => {
    const { client } = answering(new MYOBClient("i"), () => body);
    await expect(client.fetchClients()).rejects.toThrow("MYOB /Contact/Customer");
  });
});

describe("QuickBooks", () => {
  const start = (path: string) => Number(/STARTPOSITION (\d+)/.exec(path)?.[1] ?? 1);
  it.each([
    ["Customer", "fetchClients"],
    ["Invoice", "fetchJobs"],
  ] as const)("reads every %s past the first 1,000, in an order that holds still", async (entity, read) => {
    const { client, asked } = answering(new QuickBooksClient("i"), (path) => ({
      QueryResponse: {
        [entity]: Array.from({ length: start(path) === 1 ? 1000 : 3 }, (_, i) => ({
          Id: String(start(path) + i),
          DisplayName: "Mock",
        })),
      },
    }));
    const rows = await client[read]();
    expect(rows).toHaveLength(1003);
    expect(asked).toHaveLength(2);
    for (const path of asked) expect(path).toContain("ORDERBY Id");
  });
  it("takes an answer with no customers in it as none", async () => {
    const { client } = answering(new QuickBooksClient("i"), () => ({ QueryResponse: {} }));
    expect(await client.fetchClients()).toEqual([]);
  });
  it("fails on an answer that is not one, or a list that goes nowhere", async () => {
    const none = answering(new QuickBooksClient("i"), () => ({}));
    await expect(none.client.fetchClients()).rejects.toThrow("not a list");
    const same = Array.from({ length: 1000 }, (_, i) => ({ Id: String(i), DisplayName: "M" }));
    const stuck = answering(new QuickBooksClient("i"), () => ({ QueryResponse: { Customer: same } }));
    await expect(stuck.client.fetchClients()).rejects.toThrow("did not move");
  });
});

describe("Ascora and ServiceM8", () => {
  it("reads each Ascora page", async () => {
    const { client } = answering(new AscoraClient("i"), (path) => ({
      data: [{ id: /[?&]page=(\d)/.exec(path)![1], name: "M", status: "new" }],
      meta: { last_page: 3 },
    }));
    expect(ids(await client.fetchClients())).toEqual(["1", "2", "3"]);
    expect(ids(await client.fetchJobs())).toEqual(["1", "2", "3"]);
  });
  it("does not take an error in place of a ServiceM8 list for an empty one", async () => {
    const { client } = answering(new ServiceM8Client("i"), () => ({ errorCode: 500 }));
    await expect(client.fetchClients()).rejects.toThrow("not a list");
    await expect(client.fetchJobs()).rejects.toThrow("not a list");
  });
});

it("reports nothing as synced for having only been read", async () => {
  for (const { client } of [
    answering(new MYOBClient("i"), () => ({ Items: [] })),
    answering(new QuickBooksClient("i"), () => ({ QueryResponse: {} })),
    answering(new AscoraClient("i"), () => ({ data: [], meta: { last_page: 1 } })),
    answering(new ServiceM8Client("i"), () => []),
  ]) {
    await client.fetchClients();
    await client.fetchJobs();
  }
  expect(logSync).not.toHaveBeenCalled();
});
