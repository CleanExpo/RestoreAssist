/**
 * RA-7649: tax invoices carry the business's ABN.
 *
 * Settings > Organisation saves the ABN on the Organization, which no invoice
 * read: the PDF, public page and send email took it only from Business
 * details on a User row. An account whose ABN was typed only in Settings >
 * Organisation sent tax invoices with no ABN.
 */
import { describe, expect, it } from "vitest";
import { invoiceSeller, missingRequiredAbn } from "@/lib/invoices/invoice-seller";

// A valid ABN (checksum passes), stored the way Settings > Organisation saves it.
const ORG_ABN = "51824753556";

describe("invoiceSeller: ABN", () => {
  it("shows the organisation's ABN when Business details has none", () => {
    const seller = invoiceSeller({
      role: "ADMIN",
      name: "Owner",
      businessName: "Coastal Restoration Pty Ltd",
      businessABN: null,
      organization: { abn: ORG_ABN, country: "AU", owner: null },
    });
    expect(seller.businessABN).toBe("51 824 753 556");
  });

  it("shows the organisation's ABN on a manager's invoice too", () => {
    const seller = invoiceSeller({
      role: "MANAGER",
      name: "Sam",
      organization: {
        abn: ORG_ABN,
        country: "AU",
        owner: { businessName: "Coastal Restoration Pty Ltd", businessABN: null },
      },
    });
    expect(seller.businessABN).toBe("51 824 753 556");
  });

  it("falls back to Business details when the organisation has no ABN", () => {
    const seller = invoiceSeller({
      role: "ADMIN",
      businessName: "Coastal",
      businessABN: "51 824 753 556",
      organization: { abn: null, country: "AU", owner: null },
    });
    expect(seller.businessABN).toBe("51 824 753 556");
  });
});

describe("missingRequiredAbn", () => {
  it("blocks an Australian business with no ABN anywhere", () => {
    expect(
      missingRequiredAbn(
        { role: "ADMIN", businessName: "Coastal", organization: { abn: null, country: "AU" } },
        "AUD",
      ),
    ).toBe(true);
  });

  it("blocks an Australian business whose ABN fails the checksum", () => {
    expect(
      missingRequiredAbn(
        { role: "ADMIN", businessName: "Coastal", businessABN: "12 345 678 901", organization: null },
        "AUD",
      ),
    ).toBe(true);
  });

  it("lets an Australian business with a valid organisation ABN send", () => {
    expect(
      missingRequiredAbn(
        { role: "ADMIN", businessName: "Coastal", organization: { abn: ORG_ABN, country: "AU" } },
        "AUD",
      ),
    ).toBe(false);
  });

  it("never blocks a New Zealand business", () => {
    expect(
      missingRequiredAbn(
        { role: "ADMIN", businessName: "Kiwi Dry", organization: { abn: null, country: "NZ" } },
        "NZD",
      ),
    ).toBe(false);
  });

  it("treats an account with no organisation by the invoice currency", () => {
    expect(missingRequiredAbn({ role: "ADMIN", businessName: "Solo" }, "NZD")).toBe(false);
    expect(missingRequiredAbn({ role: "ADMIN", businessName: "Solo" }, "AUD")).toBe(true);
  });
});
