/**
 * Unit tests for syncInvoiceToXero — covers happy path, 409 conflict recovery,
 * and HTTP error propagation from the update sub-request.
 *
 * All fetch calls are mocked — no real API or DB access.
 */

import { describe, it, expect, vi, beforeEach } from "vitest";
import type { Integration } from "@prisma/client";

// ── Mocks ─────────────────────────────────────────────────────────────────────

vi.mock("@/lib/services/xero/credentials", () => ({
  getValidXeroAccessToken: vi.fn(),
}));

vi.mock("../../gst-rules", () => ({
  getGstTreatment: vi.fn().mockReturnValue({ xeroTaxType: "OUTPUT" }),
}));

vi.mock("../../gst-treatment-rules", () => ({
  getGSTTreatment: vi.fn().mockReturnValue({ taxType: "OUTPUT" }),
}));

import { syncInvoiceToXero } from "../../xero";
import { SyncRefusedError } from "../../sync-error";
import { getValidXeroAccessToken } from "@/lib/services/xero/credentials";
import { ADJUSTED_INVOICE, PERCENT_ADJUSTED_INVOICE } from "@/lib/invoices/__tests__/fixtures/adjusted-invoice";

// ── Helpers ───────────────────────────────────────────────────────────────────

function makeIntegration(overrides: Partial<Integration> = {}): Integration {
  return {
    id: "int-1",
    provider: "XERO",
    name: "Xero",
    accessToken: "access-token",
    refreshToken: "refresh-token",
    tenantId: "tenant-123",
    expiresAt: null,
    status: "ACTIVE",
    userId: "user-1",
    workspaceId: "ws-1",
    createdAt: new Date(),
    updatedAt: new Date(),
    errorMessage: null,
    metadata: null,
    ...overrides,
  } as unknown as Integration;
}

function makeInvoice(overrides: Record<string, unknown> = {}) {
  return {
    customerName: "Acme Corp",
    customerEmail: "acme@example.com",
    customerPhone: null,
    customerABN: null,
    invoiceDate: new Date("2026-01-15"),
    dueDate: new Date("2026-01-29"),
    invoiceNumber: "INV-001",
    status: "SENT",
    lineItems: [
      {
        description: "Water extraction",
        category: "LABOUR",
        quantity: 2,
        unitPrice: 15000, // cents
        subtotal: 30000,
      },
    ],
    currency: "AUD",
    discountAmount: 0,
    shippingAmount: 0,
    ...overrides,
  };
}

function mockFetchOnce(status: number, body: unknown) {
  return vi.fn().mockResolvedValueOnce({
    ok: status >= 200 && status < 300,
    status,
    statusText: String(status),
    json: () => Promise.resolve(body),
  });
}

// ── Tests ─────────────────────────────────────────────────────────────────────

describe("syncInvoiceToXero", () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    vi.mocked(getValidXeroAccessToken).mockResolvedValue({ ok: true, data: "synthetic-decrypted-access" });
  });

  it("creates invoice successfully on 200", async () => {
    const xeroResponse = {
      Invoices: [
        {
          InvoiceID: "xero-inv-abc",
          InvoiceNumber: "INV-001",
          Status: "SUBMITTED",
          Total: 330,
          AmountDue: 330,
          DateString: "2026-01-15",
          DueDateString: "2026-01-29",
        },
      ],
    };
    vi.stubGlobal("fetch", mockFetchOnce(200, xeroResponse));

    const result = await syncInvoiceToXero(makeInvoice(), makeIntegration());

    expect(result.invoiceId).toBe("xero-inv-abc");
    expect(result.provider).toBe("xero");
    expect(result.status).toBe("SUBMITTED");
  });

  // RA-7650: the category alone would tax a GST-free Rounding line in Xero.
  it("RA-7650: sends a Rounding line's own GST treatment", async () => {
    const fetchMock = mockFetchOnce(200, {
      Invoices: [{ InvoiceID: "x", InvoiceNumber: "INV-001", Status: "SUBMITTED" }],
    });
    vi.stubGlobal("fetch", fetchMock);
    const rounding = (gstRate: number) => ({
      description: "Rounding",
      category: "Rounding",
      quantity: 1,
      unitPrice: gstRate ? 186 : 1,
      subtotal: gstRate ? 186 : 1,
      gstRate,
    });

    await syncInvoiceToXero(
      makeInvoice({ lineItems: [rounding(10), rounding(0)] }),
      makeIntegration(),
    );

    const sent = JSON.parse(fetchMock.mock.calls[0][1].body).Invoices[0].LineItems;
    expect(sent.map((l: { TaxType: string }) => l.TaxType)).toEqual(["OUTPUT", "NONE"]);
  });

  it.each([ADJUSTED_INVOICE, PERCENT_ADJUSTED_INVOICE])(
    "sends discount and shipping lines that add up to the invoice (%#)",
    async (adjusted) => {
      const fetchMock = mockFetchOnce(200, {
        Invoices: [{ InvoiceID: "x", InvoiceNumber: "INV-001", Status: "SUBMITTED" }],
      });
      vi.stubGlobal("fetch", fetchMock);

      await syncInvoiceToXero(makeInvoice(adjusted), makeIntegration());

      const sent = JSON.parse(fetchMock.mock.calls[0][1].body).Invoices[0].LineItems;
      expect(
        sent.map((l: any) => [Number(l.LineAmount), l.TaxAmount, l.TaxType]),
      ).toEqual([
        [100, 10, "OUTPUT"],
        [100, 0, "NONE"],
        [-10, -1, "OUTPUT"],
        [-10, 0, "NONE"],
        [50, 5, "OUTPUT"],
      ]);
      const cents = (field: string) =>
        sent.reduce((sum: number, l: any) => sum + Math.round((l[field] ?? 0) * 100), 0);
      expect(cents("LineAmount")).toBe(adjusted.subtotalExGST);
      // All of the GST is given, so Xero has none to round its own way.
      expect(cents("TaxAmount")).toBe(adjusted.gstAmount);
    },
  );

  it("sends the account chosen for a line, and leaves out one Xero would refuse", async () => {
    const fetchMock = mockFetchOnce(200, {
      Invoices: [{ InvoiceID: "x", InvoiceNumber: "INV-001", Status: "SUBMITTED" }],
    });
    vi.stubGlobal("fetch", fetchMock);
    const line = (xeroAccountCode: string | null) => ({
      ...makeInvoice().lineItems![0],
      xeroAccountCode,
    });
    await syncInvoiceToXero(
      makeInvoice({ lineItems: [line("215"), line(null), line("not an account code")] }),
      makeIntegration(),
    );
    const sent = JSON.parse(fetchMock.mock.calls[0][1].body).Invoices[0].LineItems;
    expect(sent.map((l: { AccountCode?: string }) => l.AccountCode)).toEqual(["215", undefined, undefined]);
  });

  describe("one invoice here is one invoice there", () => {
    const URL_OF = (id: string) => `https://restoreassist.app/dashboard/invoices/${id}`;
    const there = (over: Record<string, unknown> = {}) => ({
      InvoiceID: "GUID-1", InvoiceNumber: "INV-001", Type: "ACCREC", Status: "SUBMITTED", Url: URL_OF("inv-1"), ...over,
    });
    const linked = (over = {}) => makeInvoice({ id: "inv-1", externalInvoiceId: "guid-1", externalSyncProvider: "XERO", ...over });
    const writes = (fake: ReturnType<typeof xeroWith>) =>
      fake.mock.calls.filter(([, init]) => init.method !== "GET").map(([url, init]) => ({
        to: `${init.method} ${url.split("/2.0/")[1]}`, sent: JSON.parse(String(init.body)).Invoices[0],
      }));

    /** A Xero that holds these, and takes a number once, as the real one does. */
    function xeroWith(held: ReturnType<typeof there>[], lose = false, answer: Record<string, unknown> = {}) {
      const fake = vi.fn(async (url: string, init: RequestInit): Promise<Response> => {
        const path = url.split("/2.0/")[1];
        const id = /^Invoices\/(.+)$/.exec(path)?.[1];
        if (init.method === "GET") {
          if (path.includes("page=")) {
            expect((init.headers as Record<string, string>)["If-Modified-Since"]).toMatch(/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d$/);
            const [page, size] = ["page", "pageSize"].map((name) => Number(new URLSearchParams(path.split("?")[1]).get(name)));
            return Response.json({ Invoices: held.slice((page - 1) * size, page * size).map(({ Url: _url, ...one }) => one) });
          }
          if (!id) {
            const number = decodeURIComponent(path.split("InvoiceNumbers=")[1]);
            // The list leaves the address out: only the invoice itself has it.
            return Response.json({ Invoices: held.filter((one) => one.InvoiceNumber === number).map(({ Url: _url, ...one }) => one) });
          }
          const found = held.find((one) => one.InvoiceID.toLowerCase() === id.toLowerCase());
          return found ? Response.json({ Invoices: [found] }) : new Response("", { status: 404 });
        }
        const [sent] = JSON.parse(String(init.body)).Invoices;
        if (init.method === "PUT" && held.some((one) => one.InvoiceNumber === sent.InvoiceNumber)) {
          return Response.json({ Elements: [{ ValidationErrors: [{ Message: "Invoice # must be unique." }] }] }, { status: 400 });
        }
        const before = held.find((one) => one.InvoiceID === id);
        const saved = { InvoiceID: "GUID-new", ...before, ...sent };
        held.splice(0, held.length, ...held.filter((one) => one !== before), saved);
        if (lose) throw new TypeError("socket closed");
        return Response.json({ Invoices: [{ ...saved, Total: 330, AmountDue: 330, CurrencyCode: "AUD", ...answer }] });
      });
      vi.stubGlobal("fetch", fake);
      return fake;
    }

    it("changes the one it is linked to, and leaves its number and approval as they are there", async () => {
      const fake = xeroWith([there({ InvoiceNumber: "X-9", Status: "AUTHORISED" })]);
      const result = await syncInvoiceToXero(linked(), makeIntegration(), "AU");
      expect(writes(fake)).toMatchObject([
        { to: "POST Invoices/GUID-1", sent: { InvoiceID: "GUID-1", InvoiceNumber: "X-9", Status: "AUTHORISED", Url: URL_OF("inv-1") } },
      ]);
      expect(result).toMatchObject({ invoiceId: "GUID-1", balance: 330, currency: "AUD" });
    });

    it("finds the one it made when the answer was lost", async () => {
      const held: ReturnType<typeof there>[] = [];
      xeroWith(held, true);
      const mine = makeInvoice({ id: "inv-1" });
      await expect(syncInvoiceToXero(mine, makeIntegration(), "AU")).rejects.toThrow(/may or may not be there/);
      expect(held).toHaveLength(1);

      const fake = xeroWith(held);
      await syncInvoiceToXero(mine, makeIntegration(), "AU");
      expect(held).toHaveLength(1);
      expect(writes(fake).map(({ to }) => to)).toEqual(["PUT Invoices", "POST Invoices/GUID-new"]);
    });

    const since = new Date("2026-12-30T01:00:00Z");

    it("finds the one it made when the answer was lost and its number was changed there", async () => {
      const held = [there({ InvoiceNumber: "X-9", Contact: { Name: "acme corp " } })];
      const fake = xeroWith(held);
      await syncInvoiceToXero(makeInvoice({ id: "inv-1", triedSince: since }), makeIntegration(), "AU");
      expect(held).toHaveLength(1);
      expect(writes(fake)).toMatchObject([{ to: "POST Invoices/GUID-1", sent: { InvoiceNumber: "X-9" } }]);
    });

    it("makes one when the try before made none", async () => {
      const held = [there({ InvoiceID: "GUID-2", InvoiceNumber: "X-9", Url: URL_OF("inv-2"), Contact: { Name: "Acme Corp" } })];
      const fake = xeroWith(held);
      await syncInvoiceToXero(makeInvoice({ id: "inv-1", triedSince: since }), makeIntegration(), "AU");
      expect(writes(fake).map(({ to }) => to)).toEqual(["PUT Invoices"]);
    });

    it.each([["changed there since", 500, {}], ["for the same customer", 30, { Contact: { Name: "Acme Corp" } }]])(
      "sends nothing when too many were %s to tell", async (_name, count, over) => {
        const fake = xeroWith(Array.from({ length: count }, (_, n) => there({ InvoiceID: `G-${n}`, InvoiceNumber: `N-${n}`, Url: undefined, ...over })));
        await expect(syncInvoiceToXero(makeInvoice({ id: "inv-1", triedSince: since }), makeIntegration(), "AU")).rejects.toThrow(/Look for it in Xero/);
        expect(writes(fake)).toEqual([]);
      },
    );

    it.each([["paid", "PAID", /paid there/], ["voided", "VOIDED", /was voided in Xero/]])(
      "doesn't change the one a lost try made once it is %s", async (_name, Status, message) => {
        const fake = xeroWith([there({ Status })]);
        await expect(syncInvoiceToXero(makeInvoice({ id: "inv-1" }), makeIntegration(), "AU")).rejects.toThrow(message);
        expect(writes(fake).map(({ to }) => to)).toEqual(["PUT Invoices"]);
      },
    );

    it("looks at every invoice with the number, not only the first ones", async () => {
      const others = Array.from({ length: 12 }, (_, n) => there({ InvoiceID: `G-${n}`, Url: URL_OF(`other-${n}`) }));
      const fake = xeroWith([...others, there()]);
      await syncInvoiceToXero(makeInvoice({ id: "inv-1" }), makeIntegration(), "AU");
      expect(writes(fake).map(({ to }) => to)).toEqual(["PUT Invoices", "POST Invoices/GUID-1"]);
    });

    it("never advises giving it another number, which would make a second one", async () => {
      xeroWith([there({ Url: undefined })]);
      await expect(syncInvoiceToXero(makeInvoice({ id: "inv-1" }), makeIntegration(), "AU")).rejects.toThrow(/^(?!.*(give it|another number)).*doesn't need sending/);
    });

    it("knows its own address with a slash at the end", async () => {
      const fake = xeroWith([there({ InvoiceNumber: "X-9", Url: `${URL_OF("inv-1")}/` })]);
      await syncInvoiceToXero(linked(), makeIntegration(), "AU");
      expect(writes(fake)).toHaveLength(1);
    });

    it.each([
      ["another invoice", { InvoiceID: "GUID-other" }, /Xero answered for invoice GUID-other/],
      ["one it refused", { HasErrors: true, ValidationErrors: [{ Message: "Account code is not valid" }] }, /did not take the invoice: Account code/],
      ["no id", { InvoiceID: " " }, /may or may not be there/],
      ["an id that isn't text", { InvoiceID: 12 }, /may or may not be there/],
    ])("doesn't call it sent when the answer is for %s", async (_name, answer, message) => {
      xeroWith([there()], false, answer);
      await expect(syncInvoiceToXero(linked(), makeIntegration(), "AU")).rejects.toThrow(message);
    });

    it("says nothing of numbers when something else must be unique", async () => {
      const fake = vi.fn(async () => Response.json({ Elements: [{ ValidationErrors: [{ Message: "Contact name must be unique." }] }] }, { status: 400 }));
      vi.stubGlobal("fetch", fake);
      await expect(syncInvoiceToXero(makeInvoice({ id: "inv-1" }), makeIntegration(), "AU")).rejects.toThrow(/non-recoverable.*Contact name/);
      expect(fake).toHaveBeenCalledOnce();
    });

    it("refuses when the number is taken and nothing is found with it", async () => {
      vi.stubGlobal("fetch", vi.fn(async (_url: string, init: RequestInit) =>
        init.method === "PUT" ? new Response("{}", { status: 409 }) : Response.json({ Invoices: [] })));
      await expect(syncInvoiceToXero(makeInvoice({ id: "inv-1" }), makeIntegration(), "AU")).rejects.toThrow(/another invoice numbered INV-001/);
    });

    it.each(["GET", "POST"])("renews the sign-in when Xero refuses it on the %s", async (method) => {
      const fake = xeroWith([there()]);
      const real = fake.getMockImplementation()!;
      fake.mockImplementation(async (url, init) => init.method === method ? new Response("", { status: 403 }) : real(url, init));
      await expect(syncInvoiceToXero(linked(), makeIntegration(), "AU")).rejects.toThrow(/token refreshed/);
      expect(getValidXeroAccessToken).toHaveBeenLastCalledWith("int-1", expect.objectContaining({ forceRefresh: true }));
    });

    it.each([
      ["another job's", { Url: URL_OF("inv-2") }],
      ["the same job's on another site", { Url: "https://test.example/dashboard/invoices/inv-1" }],
      ["made by hand", { Url: undefined }],
      ["a bill", { Type: "ACCPAY" }],
    ])("changes nothing when its number is on one that is %s", async (_name, over) => {
      const fake = xeroWith([there(over)]);
      await expect(
        syncInvoiceToXero(makeInvoice({ id: "inv-1", mayBeThere: true }), makeIntegration(), "AU"),
      ).rejects.toThrow(/another invoice numbered INV-001/);
      expect(writes(fake).map(({ to }) => to)).toEqual(["PUT Invoices"]);
    });

    it.each([
      ["is another job's now", { Url: URL_OF("inv-2") }, /now number INV-001/],
      ["has an address of another program", { Url: "https://other.example/i/1" }, /now number INV-001/],
      ["has another number and no address", { Url: undefined, InvoiceNumber: "X-9" }, /now number X-9/],
      ["was voided", { Status: "VOIDED" }, /was voided in Xero/],
      ["is paid there", { Status: "PAID" }, /paid there/],
    ])("sends nothing when the one it is linked to %s", async (_name, over, message) => {
      const fake = xeroWith([there(over)]);
      await expect(syncInvoiceToXero(linked(), makeIntegration(), "AU")).rejects.toThrow(message);
      expect(writes(fake)).toEqual([]);
    });

    it.each([["paid", { AmountPaid: 10 }], ["credited", { AmountCredited: 10 }]])(
      "says why when Xero won't change one that is part %s", async (_name, over) => {
        const fake = xeroWith([there({ Status: "AUTHORISED", ...over })]);
        const real = fake.getMockImplementation()!;
        fake.mockImplementation(async (url, init) => init.method === "POST" ? Response.json({ Detail: "no" }, { status: 400 }) : real(url, init));
        const refused = await syncInvoiceToXero(linked(), makeIntegration(), "AU").catch((error) => error);
        expect(refused).toBeInstanceOf(SyncRefusedError);
        expect(refused.message).toMatch(/payment or credit on it.*Nothing was changed/);
      },
    );

    it("names no state or damage type that isn't known", async () => {
      const fake = xeroWith([]);
      await syncInvoiceToXero(makeInvoice({ id: "inv-1" }), makeIntegration(), "AU");
      expect(JSON.stringify(writes(fake)[0].sent)).not.toMatch(/TrackingCategories|QLD/);
    });

    it("names the state it is given", async () => {
      const fake = xeroWith([]);
      await syncInvoiceToXero(makeInvoice({ id: "inv-1", propertyState: "VIC" }), makeIntegration(), "AU");
      expect(writes(fake)[0].sent.LineItems[0].TrackingCategories).toEqual([{ Name: "State", Option: "VIC" }]);
    });

    it("makes one in the company connected now when the last was in another", async () => {
      const fake = xeroWith([]);
      expect((await syncInvoiceToXero(linked(), makeIntegration(), "AU")).invoiceId).toBe("GUID-new");
      expect(writes(fake).map(({ to }) => to)).toEqual(["PUT Invoices"]);
    });

    it("does not take an id from another system for one of Xero's", async () => {
      const fake = xeroWith([]);
      await syncInvoiceToXero(linked({ externalInvoiceId: "9", externalSyncProvider: "MYOB" }), makeIntegration(), "AU");
      expect(fake).toHaveBeenCalledOnce();
      expect(writes(fake)[0].sent).not.toHaveProperty("InvoiceID");
    });

    it.each([
      ["it failed after it was asked", new Response("", { status: 503 }), /may or may not be there/],
      ["it doesn't say which invoice it is", Response.json({ Invoices: [] }), /may or may not be there/],
      ["it said no", Response.json({ Detail: "bad line" }, { status: 400 }), /non-recoverable.*bad line/],
    ])("tells no answer from a refusal: %s", async (_name, answer, message) => {
      vi.stubGlobal("fetch", vi.fn(async () => answer));
      await expect(syncInvoiceToXero(makeInvoice(), makeIntegration(), "AU")).rejects.toThrow(message);
    });
  });

  it("throws when the credential service reports a missing access token", async () => {
    vi.mocked(getValidXeroAccessToken).mockResolvedValue({ ok: false, reason: "DISCONNECTED" });
    await expect(
      syncInvoiceToXero(makeInvoice(), makeIntegration({ accessToken: null })),
    ).rejects.toThrow("Xero credentials unavailable: DISCONNECTED");
  });

  it("throws when tenant ID is missing", async () => {
    await expect(
      syncInvoiceToXero(makeInvoice(), makeIntegration({ tenantId: null })),
    ).rejects.toThrow("No tenant ID available for Xero");
  });
});
