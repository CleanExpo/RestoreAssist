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
    function xeroWith(held: ReturnType<typeof there>[], lose = false) {
      const fake = vi.fn(async (url: string, init: RequestInit): Promise<Response> => {
        const path = url.split("/2.0/")[1];
        const id = /^Invoices\/(.+)$/.exec(path)?.[1];
        if (init.method === "GET") {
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
        return Response.json({ Invoices: [{ ...saved, Total: 330, AmountDue: 330, CurrencyCode: "AUD" }] });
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

    it.each([
      ["another job's", { Url: URL_OF("inv-2") }],
      ["made by hand", { Url: undefined }],
      ["a bill", { Type: "ACCPAY" }],
      ["voided", { Status: "VOIDED" }],
    ])("changes nothing when its number is on one that is %s", async (_name, over) => {
      const fake = xeroWith([there(over)]);
      await expect(
        syncInvoiceToXero(makeInvoice({ id: "inv-1", mayBeThere: true }), makeIntegration(), "AU"),
      ).rejects.toThrow(/another invoice numbered INV-001/);
      expect(writes(fake).map(({ to }) => to)).toEqual(["PUT Invoices"]);
    });

    it.each([
      ["is another job's now", { Url: URL_OF("inv-2") }, /now number INV-001/],
      ["has another number and no address", { Url: undefined, InvoiceNumber: "X-9" }, /now number X-9/],
      ["was voided", { Status: "VOIDED" }, /was voided in Xero/],
      ["is paid there", { Status: "PAID" }, /paid there/],
    ])("sends nothing when the one it is linked to %s", async (_name, over, message) => {
      const fake = xeroWith([there(over)]);
      await expect(syncInvoiceToXero(linked(), makeIntegration(), "AU")).rejects.toThrow(message);
      expect(writes(fake)).toEqual([]);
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
