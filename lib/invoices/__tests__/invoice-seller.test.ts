import { describe, expect, it } from "vitest";
import { invoiceSeller } from "@/lib/invoices/invoice-seller";

const owner = {
  businessName: "Coastal Restoration Pty Ltd",
  businessABN: "51 824 753 556",
  businessAddress: "4 Wharf St, Brisbane QLD 4000",
  businessPhone: "07 3000 0000",
  businessEmail: "accounts@coastal.example",
  businessLogo: "https://cdn.example/logo.png",
};

describe("invoiceSeller", () => {
  it("heads a manager's invoice with the business, not the manager", () => {
    const seller = invoiceSeller({
      role: "MANAGER",
      name: "Sam Manager",
      email: "sam@coastal.example",
      businessName: null,
      businessABN: null,
      organization: { owner },
    });
    expect(seller.businessName).toBe("Coastal Restoration Pty Ltd");
    expect(seller.businessABN).toBe("51 824 753 556");
    expect(seller.businessEmail).toBe("accounts@coastal.example");
  });

  it("heads a technician's invoice with the business ABN", () => {
    const seller = invoiceSeller({
      role: "USER",
      name: "Tech",
      email: "tech@coastal.example",
      organization: { owner },
    });
    expect(seller).toMatchObject({
      businessName: "Coastal Restoration Pty Ltd",
      businessABN: "51 824 753 556",
    });
  });

  it("uses the owner's own details when the owner raises the invoice", () => {
    const seller = invoiceSeller({ role: "ADMIN", name: "Owner", ...owner });
    expect(seller.businessName).toBe("Coastal Restoration Pty Ltd");
  });

  it("keeps the previous fallbacks so nothing prints blank", () => {
    const seller = invoiceSeller({
      role: "USER",
      name: "Solo Trader",
      email: "solo@example.com",
      organization: null,
    });
    expect(seller.businessName).toBe("Solo Trader");
    expect(seller.businessEmail).toBe("solo@example.com");
    expect(invoiceSeller({}).businessName).toBe("RestoreAssist");
  });
});
