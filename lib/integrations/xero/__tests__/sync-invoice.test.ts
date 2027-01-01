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

  it("changes the invoice it made before, by its id and not by its number", async () => {
    const answer = (InvoiceID: string) => ({ Invoices: [{ InvoiceID, InvoiceNumber: "INV-001", Total: 330 }] });
    const known = makeInvoice({ externalInvoiceId: "xero-1", externalSyncProvider: "XERO" });
    const fetchMock = mockFetchOnce(200, answer("xero-1"));
    vi.stubGlobal("fetch", fetchMock);
    await syncInvoiceToXero(known, makeIntegration());
    expect(JSON.parse(fetchMock.mock.calls[0][1].body).Invoices[0].InvoiceID).toBe("xero-1");

    vi.stubGlobal("fetch", mockFetchOnce(200, answer("another")));
    await expect(syncInvoiceToXero(known, makeIntegration())).rejects.toThrow(/not xero-1/);

    // Its number in another system is not one in this.
    const elsewhere = mockFetchOnce(200, answer("xero-2"));
    vi.stubGlobal("fetch", elsewhere);
    await syncInvoiceToXero(makeInvoice({ externalInvoiceId: "9", externalSyncProvider: "MYOB" }), makeIntegration());
    expect(JSON.parse(elsewhere.mock.calls[0][1].body).Invoices[0]).not.toHaveProperty("InvoiceID");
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

  describe("a number that is already taken", () => {
    const refusals = [
      [409, { Invoices: [{ InvoiceID: "someone-elses" }] }],
      [400, { Elements: [{ ValidationErrors: [{ Message: "Invoice # must be unique." }] }] }],
    ] as const;
    const reply = (status: number, body: unknown) => ({
      ok: status < 400, status, statusText: "", json: () => Promise.resolve(body),
    });
    const there = (over = {}) => ({
      InvoiceID: "xero-existing-id", InvoiceNumber: makeInvoice().invoiceNumber, Type: "ACCREC",
      Status: "SUBMITTED", Contact: { Name: makeInvoice().customerName }, ...over,
    });
    const updated = { InvoiceID: "xero-existing-id", InvoiceNumber: "INV-001", Status: "SUBMITTED", Total: 330, AmountDue: 330, CurrencyCode: "AUD" };

    it.each(refusals)("updates the one its own try made (%s)", async (status, body) => {
      const fetchMock = vi.fn()
        .mockResolvedValueOnce(reply(status, body))
        .mockResolvedValueOnce(reply(200, { Invoices: [there()] }))
        .mockResolvedValueOnce(reply(200, { Invoices: [updated] }));
      vi.stubGlobal("fetch", fetchMock);
      const result = await syncInvoiceToXero(makeInvoice({ mayBeThere: true }), makeIntegration());
      // PUT makes a new one only. POST would change whatever has the number.
      expect(fetchMock.mock.calls[0][1].method).toBe("PUT");
      expect(fetchMock.mock.calls[2][0]).toContain("xero-existing-id");
      expect(fetchMock.mock.calls[2][1].method).toBe("POST");
      expect(result).toMatchObject({ invoiceId: "xero-existing-id", balance: 330, currency: "AUD" });
    });

    it.each(refusals)("changes nothing when it never made one (%s)", async (status, body) => {
      const fetchMock = vi.fn().mockResolvedValue(reply(status, body));
      vi.stubGlobal("fetch", fetchMock);
      await expect(syncInvoiceToXero(makeInvoice(), makeIntegration())).rejects.toThrow(/another invoice numbered/);
      expect(fetchMock).toHaveBeenCalledOnce();
    });

    it.each([
      ["another customer's", { Contact: { Name: "Someone Else" } }],
      ["a bill", { Type: "ACCPAY" }],
      ["voided", { Status: "VOIDED" }],
    ])("changes nothing when the one there is %s", async (_name, over) => {
      const fetchMock = vi.fn()
        .mockResolvedValueOnce(reply(...refusals[1]))
        .mockResolvedValueOnce(reply(200, { Invoices: [there(over)] }));
      vi.stubGlobal("fetch", fetchMock);
      await expect(
        syncInvoiceToXero(makeInvoice({ mayBeThere: true }), makeIntegration()),
      ).rejects.toThrow(/another invoice numbered/);
      expect(fetchMock).toHaveBeenCalledTimes(2);
    });

    it.each([
      ["the update is refused", reply(403, { Detail: "locked" }), /Xero update failed \(403\) for InvoiceID xero-existing-id/],
      ["it answers for another", reply(200, { Invoices: [{ ...updated, InvoiceID: "other" }] }), /not xero-existing-id/],
    ])("throws when %s", async (_name, answer, message) => {
      vi.stubGlobal("fetch", vi.fn()
        .mockResolvedValueOnce(reply(...refusals[0]))
        .mockResolvedValueOnce(reply(200, { Invoices: [there()] }))
        .mockResolvedValueOnce(answer));
      await expect(
        syncInvoiceToXero(makeInvoice({ mayBeThere: true }), makeIntegration()),
      ).rejects.toThrow(message);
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
