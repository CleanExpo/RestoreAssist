import { describe, expect, it } from "vitest";
import {
  formatCreditNoteNumber,
  formatInvoiceNumber,
  parseBillingDocumentSuffix,
} from "../invoice-number";
import { isPrismaUniqueViolation } from "../billing-collision-retry";

describe("RA-7644 invoice-number helpers", () => {
  it("formats INV and CN with four-digit padding", () => {
    expect(formatInvoiceNumber(1)).toBe("INV-0001");
    expect(formatInvoiceNumber(42)).toBe("INV-0042");
    expect(formatCreditNoteNumber(1)).toBe("CN-0001");
  });

  it("parses legacy and new document suffixes", () => {
    expect(parseBillingDocumentSuffix("INV-0001")).toBe(1);
    expect(parseBillingDocumentSuffix("CN-0042")).toBe(42);
    expect(parseBillingDocumentSuffix("RA-2026-0007")).toBe(7);
    expect(parseBillingDocumentSuffix("CN-2026-0003")).toBe(3);
    expect(parseBillingDocumentSuffix("INV-0002-V")).toBe(2);
    expect(parseBillingDocumentSuffix("TEST-FOO")).toBe(null);
    expect(parseBillingDocumentSuffix("INV-10000")).toBe(10000);
    expect(parseBillingDocumentSuffix("RA-1999-0042")).toBe(42);
  });

  it("does not treat variation suffix as part of the numeric sequence", () => {
    expect(parseBillingDocumentSuffix("INV-0005-V")).toBe(5);
    expect(parseBillingDocumentSuffix("INV-0005-V2")).toBe(5);
  });

  it("detects Prisma P2002 unique violations", () => {
    expect(isPrismaUniqueViolation({ code: "P2002" })).toBe(true);
    expect(isPrismaUniqueViolation({ code: "P2025" })).toBe(false);
    expect(isPrismaUniqueViolation(new Error("boom"))).toBe(false);
  });
});