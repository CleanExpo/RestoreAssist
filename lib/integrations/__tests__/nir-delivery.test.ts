/** A report goes to each connected system once, whatever is asked or goes wrong. */
import { beforeEach, describe, expect, it, vi } from "vitest";
import { deliveryRecords } from "./helpers/delivery-records";

const deliveries = deliveryRecords();
const h = vi.hoisted(() => ({
  provider: "MYOB", company: "org",
  /** Customers brought in from the other system, and other clients of the same name. */
  imported: [] as Array<{ externalId: string; rawData: unknown }>, namesakes: 0,
}));
vi.mock("@/lib/prisma", () => ({
  prisma: {
    get idempotencyRecord() { return deliveries; },
    $transaction: (work: any) => deliveries.$transaction(work),
    integration: {
      findFirst: async () => ({
        id: "books", userId: "owner", workspaceId: null, provider: h.provider, name: h.provider,
        tenantId: h.company, realmId: h.company, status: "CONNECTED",
      }),
      findUnique: async () => ({ tenantId: h.company, realmId: h.company }),
    },
    externalClient: { findMany: async () => h.imported },
    client: { findUnique: async () => ({ userId: "owner" }), count: async () => h.namesakes },
    report: { findFirst: async () => ({ id: "report-1", userId: "owner", workspaceId: null }) },
    user: {
      findUnique: async () => ({
        id: "owner", role: "ADMIN", organization: null, subscriptionStatus: "ACTIVE",
        subscriptionPlan: null, subscriptionEndsAt: null, trialEndsAt: null, lifetimeAccess: false,
      }),
    },
  },
}));
vi.mock("../identity", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../identity")>()),
  isOAuthIntegration: () => true,
  getOAuthReadiness: () => ({ ready: true }),
}));
vi.mock("../oauth-handler", () => ({
  getTokens: async () => ({
    accessToken: `token-${h.company}`, isExpired: false, tokenExpiresAt: null, refreshToken: "r",
    company: h.provider === "SERVICEM8" ? null : h.company,
  }),
  markIntegrationError: vi.fn(async () => { throw new Error("status not saved"); }),
  logSync: vi.fn(async () => { throw new Error("log not saved"); }),
}));
vi.mock("../xero/nir-sync", () => ({ syncNIRJobToXero: vi.fn() }));

import { syncNIRToSpecificIntegration, type NIRJobPayload } from "../nir-sync-orchestrator";
import { withMarks } from "../synced-marks";
import { logSync } from "../oauth-handler";

const line = {
  description: "Drying", category: "Equipment", quantity: 1, unit: "day",
  unitPriceExGST: 9000, gstRate: 10, subtotalExGST: 9000,
};
const payload = {
  reportId: "report-1", priced: true, stage: "estimate" as NIRJobPayload["stage"], country: "AU" as const, currency: "AUD" as const, clientName: "Client",
  propertyAddress: "1 Test Street", reportNumber: "NIR-1", damageType: "WATER" as const,
  scopeItems: [line], totalExGST: 9000, gstAmount: 900, totalIncGST: 9900,
  inspectionDate: new Date("2026-01-01"), reportDate: new Date("2026-01-01"),
};
const send = (sendAgain?: string, job: NIRJobPayload = payload) =>
  syncNIRToSpecificIntegration("owner", "books", job, undefined, sendAgain);

const CREATE: Record<string, string> = { MYOB: "/Sale/Invoice/Service", QUICKBOOKS: "/invoice", SERVICEM8: "/job.json" };
let creates = 0;
/** How the connected system answers a create, and the records added to a ServiceM8 job. */
let answer: () => Response | Promise<Response>;
let takesMaterial: () => boolean;
/** How ServiceM8 answers when asked for a job. */
let jobThere: () => Response;
/** Everybody in the other system with the client's name. */
let found: Array<{ id: string; email?: string; phone?: string }>;
const sent: Array<{ url: string; token: string; body: any }> = [];

const created = () =>
  new Response(JSON.stringify({ uuid: "job-1", Invoice: { Id: "inv-1", DocNumber: "D-1" } }), {
    status: 200, headers: { Location: "https://books.test/Sale/Invoice/Service/inv-1" },
  });

beforeEach(() => {
  deliveries.rows.length = 0;
  creates = 0;
  h.provider = "MYOB";
  h.company = "org";
  answer = created;
  takesMaterial = () => true;
  jobThere = () => new Response("{}");
  found = [{ id: "c1" }];
  sent.length = 0;
  h.imported = [];
  h.namesakes = 0;
  vi.spyOn(console, "error").mockImplementation(() => {});
  vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    const url = String(input);
    if (init?.method === "POST") {
      const token = (init.headers as Record<string, string>).Authorization;
      sent.push({ url, token, body: JSON.parse(String(init.body)) });
    }
    if (init?.method === "POST" && url.endsWith(CREATE[h.provider])) {
      creates++;
      return answer();
    }
    if (url.endsWith("jobmaterial.json")) return new Response("{}", { status: takesMaterial() ? 200 : 400 });
    if (/\/job\/[^/]+\.json$/.test(url)) return jobThere();
    if (init?.method === "POST") {
      // A new customer.
      return new Response(JSON.stringify({ Customer: { Id: "new" } }), {
        headers: { Location: "https://books.test/Contact/Customer/new" },
      });
    }
    return new Response(JSON.stringify({
      Items: found.map((c) => ({ UID: c.id, Addresses: [{ Email: c.email, Phone1: c.phone }] })),
      QueryResponse: {
        Customer: found.map((c) => ({
          Id: c.id, PrimaryEmailAddr: { Address: c.email }, PrimaryPhone: { FreeFormNumber: c.phone },
        })),
      },
    }));
  });
});

describe.each(["MYOB", "QUICKBOOKS", "SERVICEM8"])("a job sent to %s", (provider) => {
  beforeEach(() => { h.provider = provider; });

  it("is made once, however often it is sent", async () => {
    const first = await send();
    expect(first).toMatchObject({ status: "success", externalId: expect.any(String) });
    expect(await send()).toEqual({ ...first, alreadySent: true });
    expect(creates).toBe(1);
  });

  it("is made once when it is sent twice at the same moment", async () => {
    const results = await Promise.all([send(), send()]);
    expect(creates).toBe(1);
    expect(results.filter((r) => r.status === "success" && !r.alreadySent)).toHaveLength(1);
  });

  it("isn't made again when the first answer was lost", async () => {
    answer = () => { throw new TypeError("network lost"); };
    expect((await send()).status).toBe("error");
    answer = created;
    expect(await send()).toMatchObject({ status: "error", error: expect.stringContaining("before sending it again") });
    expect(creates).toBe(1);
  });

  it.each([408, 500, 503])("isn't made again after an answer of %i, which doesn't say that nothing was made", async (status) => {
    answer = () => new Response("{}", { status });
    expect((await send()).status).toBe("error");
    answer = created;
    expect((await send()).status).toBe("error");
    expect(creates).toBe(1);
  });

  it("can be sent again once it was refused", async () => {
    answer = () => new Response("{}", { status: 400 });
    expect((await send()).status).toBe("error");
    answer = created;
    expect((await send()).status).toBe("success");
    expect(creates).toBe(2);
  });
});

it("says so when a job has changed since it was sent, and makes nothing", async () => {
  await send();
  const result = await send(undefined, { ...payload, totalExGST: 12000 });
  expect(result).toMatchObject({ status: "skipped", alreadySent: true, error: expect.stringContaining("has changed since") });
  expect(creates).toBe(1);
});

it("makes another when asked to, but not while the first may still be on its way", async () => {
  await send();
  expect(await send("again-1")).toMatchObject({ status: "success" });
  expect(creates).toBe(2);

  answer = () => { throw new TypeError("network lost"); };
  await send("again-2");
  answer = created;
  expect((await send("again-3")).status).toBe("error");
  expect(creates).toBe(3);

  for (const row of deliveries.rows) row.createdAt = new Date(Date.now() - 3_600_000);
  expect((await send("again-3")).status).toBe("success");
  expect(creates).toBe(4);
});

it("makes one more for one request to send again, however often that request arrives", async () => {
  await send();
  const second = await send("again-1");
  expect(await send("again-1")).toEqual({ ...second, alreadySent: true });
  expect(creates).toBe(2);
});

it("remembers the first delivery when sending again is refused", async () => {
  const first = await send();
  answer = () => new Response("{}", { status: 400 });
  expect((await send("again-1")).status).toBe("error");
  answer = created;
  expect(await send()).toEqual({ ...first, alreadySent: true });
  expect(creates).toBe(2);
});

it("doesn't say a job is in a company it was never sent to", async () => {
  await send();
  h.company = "other-org";
  const result = await send();
  expect(result.status).toBe("skipped");
  expect(result.error).toContain("other MYOB company");
  expect(creates).toBe(1);
});

it("takes the number ServiceM8 gives a job in its header alone", async () => {
  h.provider = "SERVICEM8";
  answer = () => new Response("", { status: 200, headers: { "x-record-uuid": "job-9" } });
  expect(await send()).toMatchObject({ status: "success", externalId: "job-9" });
});

it("doesn't say ServiceM8 refused a line when its answer was lost", async () => {
  h.provider = "SERVICEM8";
  takesMaterial = () => { throw new TypeError("network lost"); };
  const { warning } = await send();
  expect(warning).toContain("Drying");
  expect(warning).toContain("didn't say whether it took");
});

it("names the lines ServiceM8 didn't take, on a job that is there", async () => {
  h.provider = "SERVICEM8";
  takesMaterial = () => false;
  const first = await send();
  expect(first).toMatchObject({ status: "success", externalId: "job-1", warning: expect.stringContaining("Drying") });
  expect(vi.mocked(logSync).mock.lastCall?.slice(0, 5)).toEqual(["books", "FULL", "PARTIAL", 1, 1]);
  expect((await send()).warning).toBe(first.warning);
  expect(creates).toBe(1);
});

it("doesn't answer with the delivery before when the one sent again has no answer", async () => {
  await send();
  answer = () => { throw new TypeError("network lost"); };
  await send("again-1");
  answer = created;
  expect(await send()).toMatchObject({ status: "error", error: expect.stringContaining("before sending it again") });
  expect(creates).toBe(2);
});

it.each(["MYOB", "QUICKBOOKS"])("sends and records a %s invoice with one company, whoever signs in to another meanwhile", async (provider) => {
  h.provider = provider;
  const books = vi.mocked(globalThis.fetch).getMockImplementation()!;
  vi.mocked(globalThis.fetch).mockImplementation((...request) => {
    h.company = "other-org";
    return books(...request);
  });
  expect((await send()).status).toBe("success");
  expect(creates).toBe(1);
  for (const { url, token } of sent) {
    expect(url).toContain("/org/");
    expect(token).toBe("Bearer token-org");
  }
  expect((await send()).error).toContain("was connected before");
});

it.each(["MYOB", "QUICKBOOKS", "SERVICEM8"])("doesn't say %s has a job when it didn't say which one it is", async (provider) => {
  h.provider = provider;
  answer = () => new Response("{}", { status: 200 });
  expect((await send()).status).toBe("error");
  answer = created;
  expect((await send()).status).toBe("error");
  expect(creates).toBe(1);
});

it("sends no invoice for a job without an estimate, and ServiceM8 the job itself", async () => {
  const unpriced = { ...payload, priced: false, scopeItems: [], totalExGST: 0, gstAmount: 0, totalIncGST: 0 };
  for (const provider of ["MYOB", "QUICKBOOKS"]) {
    h.provider = provider;
    expect(await send(undefined, unpriced)).toMatchObject({ status: "skipped", error: expect.stringContaining("no cost estimate yet") });
  }
  expect(sent).toEqual([]);
  h.provider = "SERVICEM8";
  expect((await send(undefined, unpriced)).status).toBe("success");
});

it("doesn't call an invoice out of date because the job was finished", async () => {
  await send();
  expect(await send(undefined, { ...payload, stage: "finished", finishedAt: new Date() }))
    .toMatchObject({ status: "success", alreadySent: true });
});

describe("a job in ServiceM8", () => {
  beforeEach(() => { h.provider = "SERVICEM8"; });

  it.each([
    ["estimate", undefined, { status: "Quote" }],
    ["work", undefined, { status: "Work Order" }],
    ["finished", undefined, { status: "Completed" }],
    // 8 am in Sydney is still the day before in UTC.
    ["finished", new Date("2026-03-09T21:00:00Z"), { status: "Completed", completion_date: "2026-03-10" }],
  ] as const)("is at the stage it has here: %s", async (stage, finishedAt, expected) => {
    await send(undefined, { ...payload, stage, finishedAt });
    const { status, completion_date } = sent[0].body;
    expect({ status, ...(completion_date && { completion_date }) }).toEqual(expected);
  });

  it("isn't said to be there when the account connected now doesn't have it", async () => {
    await send();
    jobThere = () => new Response("{}", { status: 404 });
    expect(await send()).toMatchObject({ status: "skipped", error: expect.stringContaining("isn't in the ServiceM8 account") });
    expect(creates).toBe(1);
    expect((await send("again-1")).status).toBe("success");
    expect(creates).toBe(2);
  });

  it("isn't said to be there, or gone, when ServiceM8 can't be asked", async () => {
    await send();
    jobThere = () => new Response("{}", { status: 503 });
    expect(await send()).toMatchObject({ status: "error", error: expect.stringContaining("couldn't be asked") });
    expect(creates).toBe(1);
  });
});

describe.each(["MYOB", "QUICKBOOKS"])("the customer on an invoice in %s", (provider) => {
  const client = { ...payload, clientId: "cl-1", clientEmail: "jo@example.com", clientPhone: "0412 345 678" };
  /** Who the invoice was put on, and the name of anybody made for it. */
  const billed = () => {
    const invoice = sent.find(({ url }) => url.endsWith(CREATE[provider]))?.body;
    const made = sent.find(({ url }) => /customer$/i.test(url))?.body;
    return [invoice?.Customer?.UID ?? invoice?.CustomerRef?.value, made?.CompanyName ?? made?.DisplayName];
  };
  beforeEach(() => { h.provider = provider; });

  it.each([
    ["nobody of that name", [], ["new", "Client"]],
    ["the only one, without details", [{ id: "a" }], ["a", undefined]],
    ["the one with the same email", [{ id: "a", email: "al@example.com" }, { id: "b", email: "JO@example.com" }], ["b", undefined]],
    ["the one with the same phone", [{ id: "a", phone: "0499 999 999" }, { id: "b", phone: "+61 412 345 678" }], ["b", undefined]],
    ["somebody else of that name", [{ id: "a", email: "al@example.com" }], ["new", "Client (jo@example.com)"]],
  ])("is right when there is %s", async (_, people, expected) => {
    found = people;
    expect((await send(undefined, client)).status).toBe("success");
    expect(billed()).toEqual(expected);
  });

  it.each([
    ["two of that name can't be told apart", [{ id: "a" }, { id: "b" }], 0],
    ["the business has two clients of that name", [{ id: "a" }], 1],
  ])("isn't guessed when %s", async (_, people, namesakes) => {
    found = people;
    h.namesakes = namesakes;
    expect(await send(undefined, client)).toMatchObject({ status: "error", error: expect.stringContaining("nothing shows which") });
    expect(sent).toEqual([]);
    // Nothing was sent, so it can be once that is cleared up.
    found = [{ id: "b", email: "jo@example.com" }];
    expect((await send(undefined, client)).status).toBe("success");
  });

  it("is the same one for the client's next job, whatever they are called there by then", async () => {
    found = [{ id: "a", email: "jo@example.com" }];
    await send(undefined, client);
    found = [{ id: "a" }, { id: "b" }];
    sent.length = 0;
    await send("again-1", client);
    expect(billed()).toEqual(["a", undefined]);
  });

  it("is looked for again after a refusal that speaks of the customer", async () => {
    await send(undefined, client);
    answer = () => new Response(JSON.stringify({ Message: "Invalid Customer" }), { status: 400 });
    await send("again-1", client);
    answer = created;
    found = [{ id: "b", email: "jo@example.com" }];
    sent.length = 0;
    await send("again-2", client);
    expect(billed()).toEqual(["b", undefined]);
  });

  it("is the one the client was brought in from, unless that was in another company", async () => {
    h.imported = [{ externalId: "theirs", rawData: withMarks({}, { company: "org" }) }];
    await send(undefined, client);
    expect(billed()[0]).toBe("theirs");

    deliveries.rows.length = sent.length = 0;
    h.imported = [{ externalId: "theirs", rawData: withMarks({}, { company: "other-org" }) }];
    await send(undefined, client);
    expect(billed()[0]).toBe("c1");
  });

  it("isn't made a second time because the search failed", async () => {
    const books = vi.mocked(globalThis.fetch).getMockImplementation()!;
    vi.mocked(globalThis.fetch).mockImplementation(async (...request) =>
      request[1]?.method === "POST" ? books(...request) : new Response("{}", { status: 503 }));
    expect((await send(undefined, client)).error).toContain("couldn't be asked");
    expect(sent).toEqual([]);
  });
});
