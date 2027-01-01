/**
 * RA-6920 B5 — QuickBooks outbound invoice/contact push to Xero parity.
 *
 * Covers: invoice mapping (RA Invoice → QBO shape), customer upsert,
 * idempotent re-push (update, not duplicate), token-refresh on 401, and
 * non-recoverable 400 classification. Mocks global.fetch per the established
 * lib/integrations/quickbooks/__tests__/client.test.ts idiom.
 */

import { beforeEach, describe, expect, it, vi } from "vitest";

const getValidQuickBooksAccessToken = vi.fn();
vi.mock("@/lib/services/quickbooks/credentials", () => ({
  getValidQuickBooksAccessToken: (...args: unknown[]) =>
    getValidQuickBooksAccessToken(...args),
}));

import { syncInvoiceToQuickBooks } from "../quickbooks";
import { ADJUSTED_INVOICE, PERCENT_ADJUSTED_INVOICE } from "@/lib/invoices/__tests__/fixtures/adjusted-invoice";

const integration = {
  provider: "QUICKBOOKS",
  name: "QuickBooks",
  id: "integ_qbo",
  accessToken: "encrypted:must-not-be-sent",
  realmId: "realm_1",
} as any;

function baseInvoice(overrides: Record<string, unknown> = {}) {
  return {
    invoiceNumber: "RA-2026-0001",
    invoiceDate: "2026-07-01",
    dueDate: "2026-07-15",
    customerName: "Acme Restoration",
    customerEmail: "acme@example.com",
    customerPhone: "0400000000",
    currency: "AUD",
    discountAmount: 0,
    shippingAmount: 0,
    lineItems: [
      {
        description: "Water extraction",
        category: "Labour",
        quantity: 2,
        unitPrice: 5000, // $50.00 ex GST (cents)
        subtotal: 10000,
        total: 11000, // $110.00 inc GST (cents)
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

const SANDBOX = "https://sandbox-quickbooks.api.intuit.com";

beforeEach(() => {
  vi.clearAllMocks();
  getValidQuickBooksAccessToken.mockResolvedValue({ ok: true, data: "synthetic-decrypted-access" });
});

describe("syncInvoiceToQuickBooks — create", () => {
  it("maps the RA invoice to a QBO invoice and POSTs it", async () => {
    const calls: Array<{ url: string; method: string; body: any }> = [];
    vi.spyOn(global, "fetch").mockImplementation(
      async (input: any, init?: any) => {
        const url = String(input);
        const method = init?.method ?? "GET";
        const body = init?.body ? JSON.parse(init.body) : undefined;
        calls.push({ url, method, body });

        if (url.includes("/query?query=") && url.includes("Customer")) {
          return jsonResponse({ QueryResponse: {} }); // no existing customer
        }
        if (url.endsWith("/customer") && method === "POST") {
          return jsonResponse({ Customer: { Id: "cust_1" } });
        }
        if (url.endsWith("/invoice") && method === "POST") {
          return jsonResponse({
            Invoice: {
              Id: "inv_1",
              DocNumber: "RA-2026-0001",
              TotalAmt: 110,
              Balance: 110,
              Line: [],
            },
          });
        }
        throw new Error(`unexpected fetch: ${method} ${url}`);
      },
    );

    const result = await syncInvoiceToQuickBooks(baseInvoice(), integration);

    expect(result.invoiceId).toBe("inv_1");
    expect(result.provider).toBe("quickbooks");
    for (const [, options] of vi.mocked(fetch).mock.calls) {
      expect(new Headers(options?.headers).get("Authorization")).toBe("Bearer synthetic-decrypted-access");
    }
    expect(integration.accessToken).toBe("encrypted:must-not-be-sent");

    const invoicePost = calls.find(
      (c) => c.url === `${SANDBOX}/v3/company/realm_1/invoice` && c.method === "POST",
    );
    expect(invoicePost).toBeDefined();
    expect(invoicePost!.body.CustomerRef.value).toBe("cust_1");
    expect(invoicePost!.body.DocNumber).toBe("RA-2026-0001");
    expect(invoicePost!.body.Line[0].SalesItemLineDetail.Qty).toBe(2);
    expect(invoicePost!.body.Line[0].SalesItemLineDetail.UnitPrice).toBe(50);
    // GST line carries the AU tax code
    expect(invoicePost!.body.Line[0].SalesItemLineDetail.TaxCodeRef.value).toBe(
      "GST",
    );
    // No Id on the create payload (not an update)
    expect(invoicePost!.body.Id).toBeUndefined();
  });
});

describe("syncInvoiceToQuickBooks — discount and shipping", () => {
  it.each([ADJUSTED_INVOICE, PERCENT_ADJUSTED_INVOICE])(
    "sends lines that add up to the invoice before GST (%#)",
    async (adjusted) => {
      let sent: any;
      vi.spyOn(global, "fetch").mockImplementation(async (input: any, init?: any) => {
        const url = String(input);
        if (url.includes("/query?query=")) return jsonResponse({ QueryResponse: {} });
        if (url.endsWith("/customer")) return jsonResponse({ Customer: { Id: "cust_1" } });
        sent = JSON.parse(init.body);
        return jsonResponse({ Invoice: { Id: "inv_1", Line: [] } });
      });

      await syncInvoiceToQuickBooks(baseInvoice(adjusted), integration);

      const lines = sent.Line.map((line: any) => [
        line.Description.replace(/ \(.*/, ""),
        Math.round(line.Amount * 100),
        line.SalesItemLineDetail.TaxCodeRef?.value === "GST",
      ]);
      // QuickBooks adds the GST, so every amount leaves it out and says so.
      expect(sent.GlobalTaxCalculation).toBe("TaxExcluded");
      for (const line of sent.Line) {
        const { Qty, UnitPrice } = line.SalesItemLineDetail;
        expect(line.Amount).toBeCloseTo(Qty * UnitPrice, 2);
      }
      expect(lines).toEqual([
        ["Drying", 10000, true],
        ["Medical supplies", 10000, false],
        ["Discount", -1000, true],
        ["Discount", -1000, false],
        ["Shipping & Delivery", 5000, true],
      ]);
      expect(lines.reduce((sum: number, l: any) => sum + l[1], 0)).toBe(adjusted.subtotalExGST);
    },
  );
});

describe("syncInvoiceToQuickBooks — customer upsert", () => {
  it("updates an existing customer's contact details (sparse update)", async () => {
    const customerPosts: any[] = [];
    vi.spyOn(global, "fetch").mockImplementation(
      async (input: any, init?: any) => {
        const url = String(input);
        const method = init?.method ?? "GET";
        const body = init?.body ? JSON.parse(init.body) : undefined;

        if (url.includes("/query?query=") && url.includes("Customer")) {
          return jsonResponse({
            QueryResponse: {
              Customer: [{ Id: "cust_9", SyncToken: "3" }],
            },
          });
        }
        if (url.endsWith("/customer") && method === "POST") {
          customerPosts.push(body);
          return jsonResponse({ Customer: { Id: "cust_9" } });
        }
        if (url.endsWith("/invoice") && method === "POST") {
          return jsonResponse({
            Invoice: {
              Id: "inv_2",
              DocNumber: "RA-2026-0001",
              TotalAmt: 110,
              Balance: 110,
              Line: [],
            },
          });
        }
        throw new Error(`unexpected fetch: ${method} ${url}`);
      },
    );

    await syncInvoiceToQuickBooks(baseInvoice(), integration);

    expect(customerPosts).toHaveLength(1);
    expect(customerPosts[0].sparse).toBe(true);
    expect(customerPosts[0].Id).toBe("cust_9");
    expect(customerPosts[0].SyncToken).toBe("3");
    expect(customerPosts[0].PrimaryEmailAddr.Address).toBe("acme@example.com");
  });
});

describe("syncInvoiceToQuickBooks — idempotent re-push", () => {
  it("updates in place (no duplicate create) when externalInvoiceId is set", async () => {
    let createWithoutIdCalled = false;
    let updateBody: any;
    vi.spyOn(global, "fetch").mockImplementation(
      async (input: any, init?: any) => {
        const url = String(input);
        const method = init?.method ?? "GET";
        const body = init?.body ? JSON.parse(init.body) : undefined;

        if (url.includes("/query?query=") && url.includes("Customer")) {
          return jsonResponse({ QueryResponse: {} });
        }
        if (url.endsWith("/customer") && method === "POST") {
          return jsonResponse({ Customer: { Id: "cust_1" } });
        }
        if (url.includes("/invoice/inv_existing") && method === "GET") {
          return jsonResponse({
            Invoice: { Id: "inv_existing", SyncToken: "7" },
          });
        }
        if (url.endsWith("/invoice") && method === "POST") {
          if (!body.Id) createWithoutIdCalled = true;
          updateBody = body;
          return jsonResponse({
            Invoice: {
              Id: "inv_existing",
              DocNumber: "RA-2026-0001",
              TotalAmt: 110,
              Balance: 0,
              Line: [],
            },
          });
        }
        throw new Error(`unexpected fetch: ${method} ${url}`);
      },
    );

    const result = await syncInvoiceToQuickBooks(
      baseInvoice({
        externalInvoiceId: "inv_existing",
        externalSyncProvider: "quickbooks",
      }),
      integration,
    );

    expect(result.invoiceId).toBe("inv_existing");
    expect(createWithoutIdCalled).toBe(false);
    expect(updateBody.Id).toBe("inv_existing");
    expect(updateBody.SyncToken).toBe("7");
  });
});

describe("syncInvoiceToQuickBooks — error classification", () => {
  it("refreshes the token and throws (retryable) on 401", async () => {
    getValidQuickBooksAccessToken.mockResolvedValue({
      ok: true,
      data: "fresh-token",
    });
    vi.spyOn(global, "fetch").mockImplementation(
      async (input: any, init?: any) => {
        const url = String(input);
        const method = init?.method ?? "GET";
        if (url.includes("/query?query=") && url.includes("Customer")) {
          return jsonResponse({ QueryResponse: {} });
        }
        if (url.endsWith("/customer") && method === "POST") {
          return jsonResponse({ Customer: { Id: "cust_1" } });
        }
        if (url.endsWith("/invoice") && method === "POST") {
          return jsonResponse({ Fault: { type: "AUTHENTICATION" } }, 401);
        }
        throw new Error(`unexpected fetch: ${method} ${url}`);
      },
    );

    await expect(
      syncInvoiceToQuickBooks(baseInvoice(), integration),
    ).rejects.toThrow(/token refreshed, will retry/);
    expect(getValidQuickBooksAccessToken).toHaveBeenLastCalledWith("integ_qbo", { forceRefresh: true });
  });

  it("throws a non-recoverable error on a 400 that is not a duplicate", async () => {
    vi.spyOn(global, "fetch").mockImplementation(
      async (input: any, init?: any) => {
        const url = String(input);
        const method = init?.method ?? "GET";
        if (url.includes("/query?query=") && url.includes("Customer")) {
          return jsonResponse({ QueryResponse: {} });
        }
        if (url.endsWith("/customer") && method === "POST") {
          return jsonResponse({ Customer: { Id: "cust_1" } });
        }
        if (url.endsWith("/invoice") && method === "POST") {
          return jsonResponse(
            { Fault: { Error: [{ code: "2000", Message: "Invalid" }] } },
            400,
          );
        }
        throw new Error(`unexpected fetch: ${method} ${url}`);
      },
    );

    await expect(
      syncInvoiceToQuickBooks(baseInvoice(), integration),
    ).rejects.toThrow(/non-recoverable/);
    // One initial credential read is required; a payload error must not trigger another.
    expect(getValidQuickBooksAccessToken).toHaveBeenCalledExactlyOnceWith("integ_qbo");
  });

  it("recovers a duplicate DocNumber (6140) to the update path", async () => {
    let updateHappened = false;
    vi.spyOn(global, "fetch").mockImplementation(
      async (input: any, init?: any) => {
        const url = String(input);
        const method = init?.method ?? "GET";
        const body = init?.body ? JSON.parse(init.body) : undefined;

        if (url.includes("/query?query=") && url.includes("Customer")) {
          return jsonResponse({ QueryResponse: {} });
        }
        if (url.endsWith("/customer") && method === "POST") {
          return jsonResponse({ Customer: { Id: "cust_1" } });
        }
        if (url.includes("/query?query=") && url.includes("Invoice")) {
          return jsonResponse({ QueryResponse: { Invoice: [{ Id: "dup_1" }] } });
        }
        if (url.includes("/invoice/dup_1") && method === "GET") {
          return jsonResponse({ Invoice: { Id: "dup_1", SyncToken: "0", CustomerRef: { value: "cust_1" } } });
        }
        if (url.endsWith("/invoice") && method === "POST") {
          if (body.Id === "dup_1") {
            updateHappened = true;
            return jsonResponse({
              Invoice: {
                Id: "dup_1",
                DocNumber: "RA-2026-0001",
                TotalAmt: 110,
                Balance: 110,
                Line: [],
              },
            });
          }
          return jsonResponse(
            { Fault: { Error: [{ code: "6140", Message: "Duplicate" }] } },
            400,
          );
        }
        throw new Error(`unexpected fetch: ${method} ${url}`);
      },
    );

    const result = await syncInvoiceToQuickBooks(baseInvoice({ mayBeThere: true }), integration);
    expect(updateHappened).toBe(true);
    expect(result.invoiceId).toBe("dup_1");
  });
});

describe("syncInvoiceToQuickBooks — only this invoice is changed", () => {
  const books = (there: object, { search = 200 } = {}) => {
    const posts: any[] = [];
    vi.spyOn(global, "fetch").mockImplementation(async (input: any, init?: any) => {
      const url = decodeURIComponent(String(input));
      if (url.includes("FROM Customer")) return jsonResponse({ QueryResponse: {} }, search);
      if (url.includes("FROM Invoice")) return jsonResponse({ QueryResponse: { Invoice: [{ Id: "42" }] } });
      if (url.endsWith("/customer")) {
        posts.push("customer");
        return jsonResponse({ Customer: { Id: "cust_1" } });
      }
      if ((init?.method ?? "GET") === "GET") return jsonResponse({ Invoice: { Id: "42", SyncToken: "1", ...there } });
      const body = JSON.parse(init.body);
      posts.push(body);
      return body.Id
        ? jsonResponse({ Invoice: { Id: "42", TotalAmt: 110, Balance: 110, CurrencyRef: { value: "AUD" } } })
        : jsonResponse({ Fault: { Error: [{ code: "6140" }] } }, 400);
    });
    return { changed: () => posts.some((post) => post.Id), posts };
  };

  it.each([
    ["it never tried to make one", {}, "cust_1"],
    ["the one there is another customer's", { mayBeThere: true }, "cust_2"],
  ])("refuses a number that is taken when %s", async (_name, over, owner) => {
    const qb = books({ CustomerRef: { value: owner } });
    await expect(syncInvoiceToQuickBooks(baseInvoice(over), integration)).rejects.toThrow(
      /another invoice numbered RA-2026-0001/,
    );
    expect(qb.changed()).toBe(false);
  });

  it("refuses an id that is now on another number, and takes the number it was given", async () => {
    const linked = { externalInvoiceId: "42", externalSyncProvider: "QUICKBOOKS" };
    const qb = books({ DocNumber: "1007" });
    await expect(syncInvoiceToQuickBooks(baseInvoice(linked), integration)).rejects.toThrow(/now number 1007/);
    expect(qb.changed()).toBe(false);

    const result = await syncInvoiceToQuickBooks(baseInvoice({ ...linked, externalNumber: "1007" }), integration);
    expect(result).toMatchObject({ invoiceId: "42", balance: 110, currency: "AUD" });
    expect(qb.changed()).toBe(true);
  });

  it("makes no customer when it could not look for one", async () => {
    const qb = books({}, { search: 500 });
    await expect(syncInvoiceToQuickBooks(baseInvoice(), integration)).rejects.toThrow(/500/);
    expect(qb.posts).toEqual([]);
  });
});
