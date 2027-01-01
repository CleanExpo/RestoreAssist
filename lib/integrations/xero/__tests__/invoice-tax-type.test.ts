/** Xero is told the GST each line was billed with, whatever its category. */
import { afterEach, beforeEach, expect, it, vi } from "vitest";

const { getValidXeroAccessToken } = vi.hoisted(() => ({ getValidXeroAccessToken: vi.fn() }));
vi.mock("@/lib/services/xero/credentials", () => ({ getValidXeroAccessToken }));

import type { Integration } from "@prisma/client";
import { syncInvoiceToXero } from "../../xero";

const line = (category: string, gstRate: number) => ({
  description: category,
  category,
  quantity: 1,
  unitPrice: 10000,
  subtotal: 10000,
  gstRate,
  gstAmount: gstRate * 100,
  total: 10000 + gstRate * 100,
});

async function sentLines(country: "AU" | "NZ", lineItems: ReturnType<typeof line>[]) {
  const gstAmount = lineItems.reduce((sum, l) => sum + l.gstAmount, 0);
  const subtotal = lineItems.length * 10000;
  const post = vi.fn(async (..._: unknown[]) =>
    Response.json({ Invoices: [{ InvoiceID: "x", InvoiceNumber: "INV-1", Status: "SUBMITTED" }] }),
  );
  vi.stubGlobal("fetch", post);
  await syncInvoiceToXero(
    {
      customerName: "Mock",
      invoiceDate: new Date("2026-01-15"),
      dueDate: new Date("2026-01-29"),
      invoiceNumber: "INV-1",
      status: "SENT",
      lineItems,
      // Ten per cent off the lot.
      discountAmount: 0,
      discountPercentage: 10,
      subtotalExGST: subtotal * 0.9,
      gstAmount: gstAmount * 0.9,
    },
    { id: "i", provider: "XERO", name: "Xero", tenantId: "t", userId: "u" } as Integration,
    country,
  );
  const { body } = post.mock.calls[0][1] as { body: string };
  return JSON.parse(body).Invoices[0].LineItems.map(
    (l: { Description: string; TaxType: string; LineAmount: string | number }) => [
      l.Description.replace(/ \(.*/, ""),
      l.TaxType,
      Number(l.LineAmount),
    ],
  );
}

beforeEach(() => {
  getValidXeroAccessToken.mockResolvedValue({ ok: true, data: "synthetic" });
});
afterEach(() => vi.unstubAllGlobals());

it("sends the tax each line was billed with, and the same for its share of the discount", async () => {
  expect(
    await sentLines("AU", [
      line("GOVERNMENT_LEVY", 10),
      line("DISBURSEMENT", 10),
      line("GOVERNMENT_LEVY", 0),
      line("DISBURSEMENT", 0),
      line("LABOUR", 0),
    ]),
  ).toEqual([
    ["GOVERNMENT_LEVY", "OUTPUT", 100],
    ["DISBURSEMENT", "OUTPUT", 100],
    ["GOVERNMENT_LEVY", "EXEMPTOUTPUT", 100],
    ["DISBURSEMENT", "NONE", 100],
    ["LABOUR", "NONE", 100],
    ["Discount", "OUTPUT", -20],
    ["Discount", "EXEMPTOUTPUT", -10],
    ["Discount", "NONE", -20],
  ]);
});

it("uses New Zealand's tax types there", async () => {
  expect(await sentLines("NZ", [line("DISBURSEMENT", 15), line("GOVERNMENT_LEVY", 0)])).toEqual([
    ["DISBURSEMENT", "OUTPUT2", 100],
    ["GOVERNMENT_LEVY", "NONE", 100],
    ["Discount", "OUTPUT2", -10],
    ["Discount", "NONE", -10],
  ]);
});
