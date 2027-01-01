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
import { XeroClient } from "../xero/client";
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
    ["fewer records than it counts", { Items: [{ UID: "a" }], Count: 2, NextPageLink: null }],
    ["no list", {}],
  ])("fails on %s", async (_, body) => {
    const { client } = answering(new MYOBClient("i"), () => body);
    await expect(client.fetchClients()).rejects.toThrow("MYOB /Contact/Customer");
  });
  it.each([
    ["a count only the first page gives", { Items: [{ UID: "b" }] }, 3],
    ["a last page with nothing new", { Items: [{ UID: "a" }] }, undefined],
  ])("fails on %s", async (_, last, Count) => {
    const { client } = answering(new MYOBClient("i"), (path) =>
      path.includes("skip") ? last : { Items: [{ UID: "a" }], Count, NextPageLink: `${HOST}?$skip=1` },
    );
    await expect(client.fetchClients()).rejects.toThrow("MYOB /Contact/Customer");
  });
});

describe("QuickBooks", () => {
  const start = (path: string) => Number(/STARTPOSITION (\d+)/.exec(path)?.[1] ?? 1);
  const page = (all: number[], path: string) =>
    all.slice(start(path) - 1, start(path) + 999).map((id) => ({ Id: String(id), DisplayName: "Mock" }));
  const upTo = (count: number) => Array.from({ length: count }, (_, i) => i + 1);
  it.each([
    ["Customer", "fetchClients"],
    ["Invoice", "fetchJobs"],
  ] as const)("reads every %s past the first 1,000, in an order that holds still", async (entity, read) => {
    const { client, asked } = answering(new QuickBooksClient("i"), (path) => ({
      QueryResponse: { [entity]: page(upTo(1003), path) },
    }));
    expect(await client[read]()).toHaveLength(1003);
    expect(asked).toHaveLength(2);
    for (const path of asked) expect(path).toContain("ORDERBY Id");
  });
  it("does not lose one when another is taken off the list between two pages", async () => {
    let all = upTo(1500);
    const { client, asked } = answering(new QuickBooksClient("i"), (path) => {
      const answer = { QueryResponse: { Customer: page(all, path) } };
      all = all.filter((id) => id !== 5);
      return answer;
    });
    const read = ids(await client.fetchClients());
    expect(read).toHaveLength(1499);
    expect(read).toContain("1001");
    expect(asked).toHaveLength(4);
  });
  it("takes an answer with no customers in it as none", async () => {
    const { client } = answering(new QuickBooksClient("i"), () => ({ QueryResponse: {} }));
    expect(await client.fetchClients()).toEqual([]);
  });
  it.each([
    ["fewer than it says it gave", { Customer: [{ Id: "1" }], maxResults: 2 }],
    ["fewer than there are", { Customer: [{ Id: "1" }], totalCount: 2 }],
    ["none of those there are", { totalCount: 2 }],
    ["another page", { Customer: [{ Id: "1" }], startPosition: 5 }],
  ])("fails on %s", async (_, QueryResponse) => {
    const { client } = answering(new QuickBooksClient("i"), () => ({ QueryResponse }));
    await expect(client.fetchClients()).rejects.toThrow("QuickBooks Customer");
  });
  it("fails on an answer that is not one, or a list that goes nowhere", async () => {
    const none = answering(new QuickBooksClient("i"), () => ({}));
    await expect(none.client.fetchClients()).rejects.toThrow("not a list");
    const same = Array.from({ length: 1000 }, (_, i) => ({ Id: String(i), DisplayName: "M" }));
    const stuck = answering(new QuickBooksClient("i"), () => ({ QueryResponse: { Customer: same } }));
    await expect(stuck.client.fetchClients()).rejects.toThrow("kept changing");
  });
});

describe("Ascora and ServiceM8", () => {
  it.each([
    ["does not say how many pages there are", { data: [{ id: "1" }], meta: {} }],
    ["gives the same page again", { data: [{ id: "1" }], meta: { last_page: 9 } }],
    ["gives the same page for the last one", { data: [{ id: "1" }], meta: { last_page: 2 } }],
    ["gives another page", { data: [{ id: "1" }], meta: { last_page: 1, current_page: 2 } }],
    ["gives fewer than it counts", { data: [{ id: "1" }], meta: { last_page: 1, total: 2 } }],
  ])("stops when Ascora %s", async (_, body) => {
    const { client } = answering(new AscoraClient("i"), () => body);
    await expect(client.fetchClients()).rejects.toThrow("Ascora /customers");
  });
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

it("counts one that ServiceM8 lists twice once", async () => {
  const { client } = answering(new ServiceM8Client("i"), () => [
    { uuid: "1", name: "M" },
    { uuid: "1", name: "M" },
  ]);
  expect(ids(await client.fetchClients())).toEqual(["1"]);
  expect(ids(await client.fetchJobs())).toEqual(["1"]);
  const { client: without } = answering(new ServiceM8Client("i"), () => [{ name: "M" }]);
  await expect(without.fetchClients()).rejects.toThrow("not a list");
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

describe("Xero", () => {
  const contact = (id: string) => ({ ContactID: id, Name: id, IsCustomer: true });
  const pageOf = (path: string) => Number(/[?&]page=(\d+)/.exec(path)![1]);
  it("counts one that moved to the next page once", async () => {
    const { client } = answering(new XeroClient("i"), (path) => ({
      Contacts: pageOf(path) === 1 ? [contact("a"), contact("b")] : [contact("b"), contact("c")],
      pagination: { page: pageOf(path), pageCount: 2, itemCount: 3 },
    }));
    expect(ids(await client.fetchClients())).toEqual(["a", "b", "c"]);
  });
  it.each([
    ["the first page again", { page: 1, pageCount: 2 }],
    ["fewer records than it counts", { pageCount: 1, itemCount: 5 }],
    ["nothing new", { pageCount: 9 }],
    ["nothing new on the last page", { pageCount: 2 }],
  ])("fails on %s", async (_, pagination) => {
    const { client } = answering(new XeroClient("i"), () => ({ Contacts: [contact("a")], pagination }));
    await expect(client.fetchClients()).rejects.toThrow(/^Xero (gave page|list)/);
  });
  it("counts one listed twice on a page once, and takes an empty page after a full one for the end", async () => {
    const full = Array.from({ length: 100 }, (_, n) => contact(String(n % 99)));
    const { client, asked } = answering(new XeroClient("i"), (path) => ({
      Contacts: pageOf(path) === 1 ? full : [],
    }));
    expect(await client.fetchClients()).toHaveLength(99);
    expect(asked).toHaveLength(2);
  });
  it("remembers how many there are when only the first page says", async () => {
    const { client } = answering(new XeroClient("i"), (path) =>
      pageOf(path) === 1
        ? { Contacts: [contact("a")], pagination: { pageCount: 2, itemCount: 3 } }
        : { Contacts: [contact("b")] },
    );
    await expect(client.fetchClients()).rejects.toThrow("2 of 3");
  });
});
