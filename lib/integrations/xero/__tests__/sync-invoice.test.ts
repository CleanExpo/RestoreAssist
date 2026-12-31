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
        [100, undefined, "OUTPUT"],
        [100, undefined, "NONE"],
        [-10, -1, "OUTPUT"],
        [-10, 0, "NONE"],
        [50, 5, "OUTPUT"],
      ]);
      const cents = (field: string) =>
        sent.reduce((sum: number, l: any) => sum + Math.round((l[field] ?? 0) * 100), 0);
      expect(cents("LineAmount")).toBe(adjusted.subtotalExGST);
      // Xero works out the GST on the first line itself: $10.
      expect(cents("TaxAmount") + 1000).toBe(adjusted.gstAmount);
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

  it("recovers from 409 by updating the existing invoice", async () => {
    const conflictBody = {
      Invoices: [{ InvoiceID: "xero-existing-id" }],
    };
    const updateBody = {
      Invoices: [
        {
          InvoiceID: "xero-existing-id",
          InvoiceNumber: "INV-001",
          Status: "SUBMITTED",
          Total: 330,
          AmountDue: 330,
          DateString: "2026-01-15",
          DueDateString: "2026-01-29",
        },
      ],
    };

    const fetchMock = vi
      .fn()
      // First call: POST /Invoices — 409 conflict
      .mockResolvedValueOnce({
        ok: false,
        status: 409,
        statusText: "Conflict",
        json: () => Promise.resolve(conflictBody),
      })
      // Second call: POST /Invoices/{existingId} — update succeeds
      .mockResolvedValueOnce({
        ok: true,
        status: 200,
        statusText: "OK",
        json: () => Promise.resolve(updateBody),
      });

    vi.stubGlobal("fetch", fetchMock);

    const result = await syncInvoiceToXero(makeInvoice(), makeIntegration());

    expect(fetchMock).toHaveBeenCalledTimes(2);
    // Second call should target the specific InvoiceID
    expect(fetchMock.mock.calls[1][0]).toContain("xero-existing-id");
    expect(fetchMock.mock.calls[1][1].method).toBe("POST");
    expect(result.invoiceId).toBe("xero-existing-id");
  });

  it("throws a clear HTTP error when the 409 update sub-request fails", async () => {
    const conflictBody = {
      Invoices: [{ InvoiceID: "xero-existing-id" }],
    };
    const updateErrorBody = {
      Detail: "Invoice is locked and cannot be updated",
    };

    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce({
        ok: false,
        status: 409,
        statusText: "Conflict",
        json: () => Promise.resolve(conflictBody),
      })
      .mockResolvedValueOnce({
        ok: false,
        status: 403,
        statusText: "Forbidden",
        json: () => Promise.resolve(updateErrorBody),
      });

    vi.stubGlobal("fetch", fetchMock);

    await expect(
      syncInvoiceToXero(makeInvoice(), makeIntegration()),
    ).rejects.toThrow(
      /Xero update failed \(403\) for InvoiceID xero-existing-id/,
    );
  });

  it("throws when 409 response contains no recoverable InvoiceID", async () => {
    const conflictBody = { Detail: "Duplicate detected" };

    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValueOnce({
        ok: false,
        status: 409,
        statusText: "Conflict",
        json: () => Promise.resolve(conflictBody),
      }),
    );

    await expect(
      syncInvoiceToXero(makeInvoice(), makeIntegration()),
    ).rejects.toThrow(/could not recover existing InvoiceID/);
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
