/**
 * RA-6920 B5 — MYOB outbound invoice/contact push to Xero parity.
 *
 * Covers: the company-file field fix (Integration.tenantId, not the
 * non-existent companyFileId), invoice mapping, customer upsert, idempotent
 * re-push (PUT update, not duplicate), and token-refresh on 401. Mocks
 * global.fetch per the established test idiom.
 */

import { beforeEach, describe, expect, it, vi } from "vitest";

const getValidMYOBAccessToken = vi.fn();
vi.mock("@/lib/services/myob/credentials", () => ({
  getValidMYOBAccessToken: (...args: unknown[]) =>
    getValidMYOBAccessToken(...args),
}));

import { syncInvoiceToMYOB } from "../myob";
import { ADJUSTED_INVOICE, PERCENT_ADJUSTED_INVOICE } from "@/lib/invoices/__tests__/fixtures/adjusted-invoice";

const integration = {
  provider: "MYOB",
  name: "MYOB",
  id: "integ_myob",
  accessToken: "encrypted:must-not-be-sent",
  tenantId: "cf_1", // MYOB company file Id lives here (set by the OAuth client)
} as any;

function baseInvoice(overrides: Record<string, unknown> = {}) {
  return {
    invoiceNumber: "RA-2026-0002",
    invoiceDate: "2026-07-01",
    dueDate: "2026-07-15",
    status: "SENT",
    customerName: "Acme Restoration",
    customerEmail: "acme@example.com",
    customerPhone: "0400000000",
    discountAmount: 0,
    shippingAmount: 0,
    lineItems: [
      {
        description: "Water extraction",
        category: "Labour",
        quantity: 2,
        unitPrice: 5000,
        total: 11000,
        gstRate: 10,
      },
    ],
    ...overrides,
  };
}

function jsonResponse(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

function createdResponse(location: string) {
  return new Response(null, { status: 201, headers: { Location: location } });
}

const BASE = "https://api.myob.com/accountright"; // sandbox default

beforeEach(() => {
  vi.clearAllMocks();
  getValidMYOBAccessToken.mockResolvedValue({ ok: true, data: "synthetic-decrypted-access" });
});

describe("syncInvoiceToMYOB — discount and shipping", () => {
  it.each([ADJUSTED_INVOICE, PERCENT_ADJUSTED_INVOICE])(
    "sends lines and freight that add up to the invoice total (%#)",
    async (adjusted) => {
      let sent: any;
      vi.spyOn(global, "fetch").mockImplementation(async (input: any, init?: any) => {
        const url = String(input);
        if (url.includes("$filter")) return jsonResponse({ Items: [] });
        if (url.endsWith("/Contact/Customer")) {
          return createdResponse(`${BASE}/cf_1/Contact/Customer/cust_1`);
        }
        if (init?.method === "POST") {
          sent = JSON.parse(init.body);
          return createdResponse(`${BASE}/cf_1/Sale/Invoice/inv_1`);
        }
        return jsonResponse({ UID: "inv_1" });
      });

      await syncInvoiceToMYOB(baseInvoice(adjusted), integration);

      const lines = sent.Lines.map((line: any) => [
        Math.round(line.Total * 100),
        line.TaxCode?.UID === "GST",
      ]);
      expect(lines).toEqual([
        [11000, true],
        [10000, false],
        [-1100, true],
        [-1000, false],
      ]);
      // The invoice says its amounts include GST, so the unit prices do too.
      expect(sent.IsTaxInclusive).toBe(true);
      expect(sent.Lines.map((line: any) => line.UnitPrice)).toEqual([110, 100, -11, -10]);
      expect(sent.Freight).toBe(55);
      expect(
        lines.reduce((sum: number, l: any) => sum + l[0], 0) + sent.Freight * 100,
      ).toBe(adjusted.totalIncGST);
    },
  );
});

describe("syncInvoiceToMYOB — create", () => {
  it("uses Integration.tenantId as the company file id and POSTs the invoice", async () => {
    const calls: Array<{ url: string; method: string; body: any }> = [];
    vi.spyOn(global, "fetch").mockImplementation(
      async (input: any, init?: any) => {
        const url = String(input);
        const method = init?.method ?? "GET";
        const body = init?.body ? JSON.parse(init.body) : undefined;
        calls.push({ url, method, body });

        if (url.includes("/Contact/Customer") && url.includes("$filter")) {
          return jsonResponse({ Items: [] });
        }
        if (url.endsWith("/Contact/Customer") && method === "POST") {
          return createdResponse(`${BASE}/cf_1/Contact/Customer/cust_1`);
        }
        if (url.endsWith("/Sale/Invoice") && method === "POST") {
          return createdResponse(`${BASE}/cf_1/Sale/Invoice/inv_1`);
        }
        if (url.includes("/Sale/Invoice/inv_1") && method === "GET") {
          return jsonResponse({
            UID: "inv_1",
            Number: "RA-2026-0002",
            Status: "Open",
            TotalAmount: 110,
            BalanceDueAmount: 110,
            URI: `${BASE}/cf_1/Sale/Invoice/inv_1`,
          });
        }
        throw new Error(`unexpected fetch: ${method} ${url}`);
      },
    );

    const result = await syncInvoiceToMYOB(baseInvoice(), integration);

    expect(result.invoiceId).toBe("inv_1");
    expect(result.provider).toBe("myob");
    for (const [, options] of vi.mocked(fetch).mock.calls) {
      expect(new Headers(options?.headers).get("Authorization")).toBe("Bearer synthetic-decrypted-access");
    }
    expect(integration.accessToken).toBe("encrypted:must-not-be-sent");

    const invoicePost = calls.find(
      (c) => c.url === `${BASE}/cf_1/Sale/Invoice` && c.method === "POST",
    );
    expect(invoicePost).toBeDefined();
    // Company file id (tenantId) is in the URL — the companyFileId bug is fixed
    expect(invoicePost!.url).toContain("/cf_1/");
    expect(invoicePost!.body.Customer.UID).toBe("cust_1");
    expect(invoicePost!.body.Number).toBe("RA-2026-0002");
    expect(invoicePost!.body.Lines[0].Quantity).toBe(2);
    expect(invoicePost!.body.Lines[0].TaxCode.UID).toBe("GST");
    expect(invoicePost!.body.UID).toBeUndefined(); // create, not update
  });

  it("throws when the company file id (tenantId) is missing", async () => {
    await expect(
      syncInvoiceToMYOB(baseInvoice(), {
        ...integration,
        tenantId: null,
      } as any),
    ).rejects.toThrow(/No company file ID/);
  });
});

describe("syncInvoiceToMYOB — customer upsert", () => {
  it("refreshes an existing customer's contact details via GET-merge-PUT", async () => {
    let customerPut: any;
    vi.spyOn(global, "fetch").mockImplementation(
      async (input: any, init?: any) => {
        const url = String(input);
        const method = init?.method ?? "GET";
        const body = init?.body ? JSON.parse(init.body) : undefined;

        if (url.includes("/Contact/Customer") && url.includes("$filter")) {
          return jsonResponse({ Items: [{ UID: "cust_9" }] });
        }
        if (url.includes("/Contact/Customer/cust_9") && method === "GET") {
          return jsonResponse({
            UID: "cust_9",
            CompanyName: "Acme Restoration",
            Addresses: [{ Location: 1 }],
            RowVersion: "5",
          });
        }
        if (url.includes("/Contact/Customer/cust_9") && method === "PUT") {
          customerPut = body;
          return jsonResponse({});
        }
        if (url.endsWith("/Sale/Invoice") && method === "POST") {
          return createdResponse(`${BASE}/cf_1/Sale/Invoice/inv_2`);
        }
        if (url.includes("/Sale/Invoice/inv_2") && method === "GET") {
          return jsonResponse({
            UID: "inv_2",
            Number: "RA-2026-0002",
            Status: "Open",
            TotalAmount: 110,
            BalanceDueAmount: 110,
            URI: "",
          });
        }
        throw new Error(`unexpected fetch: ${method} ${url}`);
      },
    );

    await syncInvoiceToMYOB(baseInvoice(), integration);

    expect(customerPut).toBeDefined();
    expect(customerPut.UID).toBe("cust_9");
    expect(customerPut.Addresses[0].Email).toBe("acme@example.com");
    expect(customerPut.Addresses[0].Phone1).toBe("0400000000");
  });
});

describe("syncInvoiceToMYOB — idempotent re-push", () => {
  it("PUTs an update (no duplicate create) when externalInvoiceId is set", async () => {
    let createCalled = false;
    let putBody: any;
    vi.spyOn(global, "fetch").mockImplementation(
      async (input: any, init?: any) => {
        const url = String(input);
        const method = init?.method ?? "GET";
        const body = init?.body ? JSON.parse(init.body) : undefined;

        if (url.includes("/Contact/Customer") && url.includes("$filter")) {
          return jsonResponse({ Items: [] });
        }
        if (url.endsWith("/Contact/Customer") && method === "POST") {
          return createdResponse(`${BASE}/cf_1/Contact/Customer/cust_1`);
        }
        if (url.endsWith("/Sale/Invoice") && method === "POST") {
          createCalled = true;
          return createdResponse(`${BASE}/cf_1/Sale/Invoice/should_not_happen`);
        }
        if (url.includes("/Sale/Invoice/inv_existing") && method === "GET") {
          return jsonResponse({
            UID: "inv_existing",
            Number: "RA-2026-0002",
            Status: "Open",
            TotalAmount: 110,
            BalanceDueAmount: 0,
            RowVersion: "9",
            URI: "",
          });
        }
        if (url.includes("/Sale/Invoice/inv_existing") && method === "PUT") {
          putBody = body;
          return jsonResponse({});
        }
        throw new Error(`unexpected fetch: ${method} ${url}`);
      },
    );

    const result = await syncInvoiceToMYOB(
      baseInvoice({
        externalInvoiceId: "inv_existing",
        externalSyncProvider: "myob",
      }),
      integration,
    );

    expect(result.invoiceId).toBe("inv_existing");
    expect(createCalled).toBe(false);
    expect(putBody.UID).toBe("inv_existing");
    expect(putBody.RowVersion).toBe("9");
  });
});

describe("syncInvoiceToMYOB — error classification", () => {
  it("refreshes the token and throws (retryable) on 401", async () => {
    getValidMYOBAccessToken.mockResolvedValue({ ok: true, data: "fresh" });
    vi.spyOn(global, "fetch").mockImplementation(
      async (input: any, init?: any) => {
        const url = String(input);
        const method = init?.method ?? "GET";
        if (url.includes("/Contact/Customer") && url.includes("$filter")) {
          return jsonResponse({ Items: [] });
        }
        if (url.endsWith("/Contact/Customer") && method === "POST") {
          return createdResponse(`${BASE}/cf_1/Contact/Customer/cust_1`);
        }
        if (url.endsWith("/Sale/Invoice") && method === "POST") {
          return jsonResponse({ Errors: [{ Message: "Unauthorized" }] }, 401);
        }
        throw new Error(`unexpected fetch: ${method} ${url}`);
      },
    );

    await expect(
      syncInvoiceToMYOB(baseInvoice(), integration),
    ).rejects.toThrow(/token refreshed, will retry/);
    expect(getValidMYOBAccessToken).toHaveBeenLastCalledWith("integ_myob", { forceRefresh: true });
  });
});

describe("syncInvoiceToMYOB — terms and notes", () => {
  it("counts the days between the two dates, and keeps internal notes here", async () => {
    let sent: any;
    vi.spyOn(global, "fetch").mockImplementation(async (input: any, init?: any) => {
      const url = String(input);
      if (url.includes("$filter")) return jsonResponse({ Items: [] });
      if (url.endsWith("/Contact/Customer")) {
        return createdResponse(`${BASE}/cf_1/Contact/Customer/cust_1`);
      }
      if (init?.method === "POST") {
        sent = JSON.parse(init.body);
        return createdResponse(`${BASE}/cf_1/Sale/Invoice/inv_1`);
      }
      return jsonResponse({ UID: "inv_1" });
    });
    await syncInvoiceToMYOB(
      baseInvoice({
        // Made at midnight and due at the end of its last day: 14 days, not 15.
        invoiceDate: "2026-07-01T00:00:00.000Z",
        dueDate: "2026-07-15T10:00:00.000Z",
        notes: "STAFF_ONLY",
      }),
      integration,
    );
    expect(sent.Terms.BalanceDueDate).toBe(14);
    expect(JSON.stringify(sent)).not.toContain("STAFF_ONLY");
  });
});

describe("syncInvoiceToMYOB — after a try that gave no answer", () => {
  const calls: Array<{ url: string; method: string }> = [];
  const myob = (found: object[]) => {
    calls.length = 0;
    vi.spyOn(global, "fetch").mockImplementation(async (input: any, init?: any) => {
      const url = decodeURIComponent(String(input));
      const method = init?.method ?? "GET";
      calls.push({ url, method });
      if (url.includes("/Sale/Invoice?$filter")) return jsonResponse({ Items: found });
      if (url.includes("$filter")) return jsonResponse({ Items: [] });
      if (url.endsWith("/Contact/Customer")) return createdResponse(`${BASE}/cf_1/Contact/Customer/cust_1`);
      if (method === "POST") return createdResponse(`${BASE}/cf_1/Sale/Invoice/inv_new`);
      return jsonResponse({ UID: found.length ? "inv_there" : "inv_new", RowVersion: "1" });
    });
  };
  const madeOne = () => calls.some(({ url, method }) => method === "POST" && url.endsWith("/Sale/Invoice"));

  it("changes the one it had made for this customer", async () => {
    myob([{ UID: "inv_there" }]);
    const result = await syncInvoiceToMYOB(baseInvoice({ mayBeThere: true }), integration);
    expect(result.invoiceId).toBe("inv_there");
    expect(madeOne()).toBe(false);
    expect(calls.find(({ url }) => url.includes("/Sale/Invoice?$filter"))!.url).toContain(
      "Number eq 'RA-2026-0002' and Customer/UID eq guid'cust_1'",
    );
  });

  it("makes one when it had not, and does not look when nothing was tried", async () => {
    myob([]);
    await syncInvoiceToMYOB(baseInvoice({ mayBeThere: true }), integration);
    expect(madeOne()).toBe(true);
    myob([{ UID: "someone_elses" }]);
    await syncInvoiceToMYOB(baseInvoice(), integration);
    expect(madeOne()).toBe(true);
    expect(calls.some(({ url }) => url.includes("/Sale/Invoice?$filter"))).toBe(false);
  });
});

describe("syncInvoiceToMYOB — the customer it already has", () => {
  const books = (status: number, found: object[]) => {
    const calls: Array<{ url: string; method: string }> = [];
    vi.spyOn(global, "fetch").mockImplementation(async (input: any, init?: any) => {
      const url = decodeURIComponent(String(input));
      const method = init?.method ?? "GET";
      calls.push({ url, method });
      if (url.includes("/Contact/Customer?$filter")) return jsonResponse({ Items: found }, status);
      if (url.endsWith("/Contact/Customer")) return createdResponse(`${BASE}/cf_1/Contact/Customer/cust_new`);
      if (method === "POST") return createdResponse(`${BASE}/cf_1/Sale/Invoice/inv_new`);
      return jsonResponse({ UID: "inv_new", RowVersion: "1" });
    });
    return calls;
  };
  const madeCustomer = (calls: Array<{ url: string; method: string }>) =>
    calls.some(({ url, method }) => method === "POST" && url.endsWith("/Contact/Customer"));

  it("looks for a person by first and last name, as it keeps one", async () => {
    const calls = books(200, [{ UID: "cust_9" }]);
    await syncInvoiceToMYOB(baseInvoice({ customerName: "Pat O'Example" }), integration);
    expect(calls[0].url).toContain("(FirstName eq 'Pat' and LastName eq 'O''Example')");
    expect(madeCustomer(calls)).toBe(false);
  });

  it("makes none when it could not look", async () => {
    const calls = books(500, []);
    await expect(syncInvoiceToMYOB(baseInvoice(), integration)).rejects.toThrow(/500/);
    expect(madeCustomer(calls)).toBe(false);
  });
});
