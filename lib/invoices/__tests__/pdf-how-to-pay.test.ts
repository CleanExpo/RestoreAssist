/**
 * RA-9211: the payment instructions are typed in a multi-line box and the font
 * cannot measure a line break, a tab or a letter it has no glyph for. One of
 * them used to stop every invoice PDF of that business from being made.
 */
import { describe, expect, it } from "vitest";
import { PDFParse } from "pdf-parse";
import { generateInvoicePDF } from "../pdf-generator";
import { MIXED_GST_LINES, MIXED_GST_TOTALS } from "./fixtures/mixed-gst-lines";

async function textOf(over: { howToPay?: string[]; terms?: string }) {
  const pdf = await generateInvoicePDF({
    invoice: {
      id: "inv_9211",
      invoiceNumber: "INV-9211",
      status: "SENT",
      invoiceDate: new Date("2026-12-03T00:00:00Z"),
      dueDate: new Date("2026-12-17T00:00:00Z"),
      customerName: "Mock Customer",
      customerEmail: "mock@example.com",
      ...MIXED_GST_TOTALS,
      amountPaid: 0,
      amountDue: MIXED_GST_TOTALS.totalIncGST,
      ...(over.terms ? { terms: over.terms } : {}),
    },
    lineItems: MIXED_GST_LINES,
    ...(over.howToPay ? { howToPay: over.howToPay } : {}),
  });
  const parser = new PDFParse({ data: pdf });
  return (await parser.getText()).text;
}

describe("How to pay on the invoice PDF", () => {
  it("prints lines that hold a line break, a tab and letters the font lacks", async () => {
    const text = await textOf({
      howToPay: ["Account name: Māori Café Restorations", "Quote the number.\nCall\tfirst. 水"],
    });
    expect(text).toContain("Account name: Maori Cafe Restorations");
    expect(text).toContain("Quote the number.");
    expect(text).toMatch(/Call\s+first\./);
  });

  it("prints terms typed over several lines", async () => {
    const text = await textOf({ terms: "Payment in 14 days.\r\nInterest may apply." });
    expect(text).toContain("Payment in 14 days.");
    expect(text).toContain("Interest may apply.");
  });
});
