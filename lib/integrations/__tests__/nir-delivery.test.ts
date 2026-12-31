/** A report goes to each connected system once, whatever is asked or goes wrong. */
import { beforeEach, describe, expect, it, vi } from "vitest";
import { deliveryRecords } from "./helpers/delivery-records";

const deliveries = deliveryRecords();
const h = vi.hoisted(() => ({ provider: "MYOB" }));
vi.mock("@/lib/prisma", () => ({
  prisma: {
    get idempotencyRecord() { return deliveries; },
    integration: {
      findFirst: async () => ({
        id: "books", userId: "owner", workspaceId: null, provider: h.provider, name: h.provider,
        tenantId: "org", realmId: "org", status: "CONNECTED",
      }),
      findUnique: async () => ({ tenantId: "org", realmId: "org" }),
    },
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
  getTokens: async () => ({ accessToken: "synthetic", isExpired: false }),
  markIntegrationError: vi.fn(),
  logSync: vi.fn(async () => { throw new Error("log not saved"); }),
}));
vi.mock("../xero/nir-sync", () => ({ syncNIRJobToXero: vi.fn() }));

import { syncNIRToSpecificIntegration } from "../nir-sync-orchestrator";
import { logSync } from "../oauth-handler";

const line = {
  description: "Drying", category: "Equipment", quantity: 1, unit: "day",
  unitPriceExGST: 9000, gstRate: 10, subtotalExGST: 9000,
};
const payload = {
  reportId: "report-1", country: "AU" as const, currency: "AUD" as const, clientName: "Client",
  propertyAddress: "1 Test Street", reportNumber: "NIR-1", damageType: "WATER" as const,
  scopeItems: [line], totalExGST: 9000, gstAmount: 900, totalIncGST: 9900,
  inspectionDate: new Date("2026-01-01"), reportDate: new Date("2026-01-01"),
};
const send = (sendAgain = false, job = payload) =>
  syncNIRToSpecificIntegration("owner", "books", job, undefined, sendAgain);

const CREATE: Record<string, string> = { MYOB: "/Sale/Invoice/Service", QUICKBOOKS: "/invoice", SERVICEM8: "/job.json" };
let creates = 0;
/** How the connected system answers a create, and the records added to a ServiceM8 job. */
let answer: () => Response | Promise<Response>;
let takesMaterial: () => boolean;

const created = () =>
  new Response(JSON.stringify({ uuid: "job-1", Invoice: { Id: "inv-1", DocNumber: "D-1" } }), {
    status: 200, headers: { Location: "https://books.test/Sale/Invoice/Service/inv-1" },
  });

beforeEach(() => {
  deliveries.rows.length = 0;
  creates = 0;
  h.provider = "MYOB";
  answer = created;
  takesMaterial = () => true;
  vi.spyOn(console, "error").mockImplementation(() => {});
  vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    const url = String(input);
    if (init?.method === "POST" && url.endsWith(CREATE[h.provider])) {
      creates++;
      return answer();
    }
    if (url.endsWith("jobmaterial.json")) return new Response("{}", { status: takesMaterial() ? 200 : 400 });
    // The customer is already there.
    return new Response(JSON.stringify({
      Items: [{ UID: "c1", CompanyName: "Client", Name: "Client" }],
      QueryResponse: { Customer: [{ Id: "c1", DisplayName: "Client" }] },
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

  it.each([500, 503])("isn't made again after an answer of %i, which doesn't say that nothing was made", async (status) => {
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
  const result = await send(false, { ...payload, totalExGST: 12000 });
  expect(result).toMatchObject({ status: "skipped", alreadySent: true, error: expect.stringContaining("has changed since") });
  expect(creates).toBe(1);
});

it("makes another when asked to, but not while the first may still be on its way", async () => {
  await send();
  expect(await send(true)).toMatchObject({ status: "success" });
  expect(creates).toBe(2);

  answer = () => { throw new TypeError("network lost"); };
  await send(true);
  answer = created;
  expect((await send(true)).status).toBe("error");
  expect(creates).toBe(3);

  deliveries.rows[0].createdAt = new Date(Date.now() - 3_600_000);
  expect((await send(true)).status).toBe("success");
  expect(creates).toBe(4);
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
