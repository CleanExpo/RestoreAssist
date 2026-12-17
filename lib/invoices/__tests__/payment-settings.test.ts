import { describe, expect, it, vi } from "vitest";

vi.mock("@/lib/prisma", () => ({ prisma: {} }));
vi.mock("@/lib/organization-credits", () => ({ getOrganizationOwner: vi.fn() }));

import { howToPayLines } from "../payment-settings";

describe("howToPayLines", () => {
  it("prints bank details with the invoice number as the reference", () => {
    expect(
      howToPayLines(
        {
          acceptedMethods: ["BANK_TRANSFER", "CASH"],
          bankAccountName: "Coastal Restorations",
          bankBsb: "064000",
          bankAccountNumber: "12345678",
          payId: null,
          instructions: null,
        },
        "INV-0042",
      ),
    ).toEqual([
      "Account name: Coastal Restorations",
      "BSB: 064-000",
      "Account number: 12345678",
      "Reference: INV-0042",
      "Also accepted: Cash",
    ]);
  });

  it("prints nothing when the business has not set it up", () => {
    expect(howToPayLines(null, "INV-1")).toEqual([]);
  });

  it("leaves bank details off when bank transfer is not offered", () => {
    const lines = howToPayLines({
      acceptedMethods: ["CASH", "CHEQUE"],
      bankAccountName: "X",
      bankBsb: "064000",
      bankAccountNumber: "1",
      payId: null,
      instructions: "Cheques payable to Coastal Restorations",
    });
    expect(lines).toEqual([
      "Also accepted: Cash, Cheque",
      "Cheques payable to Coastal Restorations",
    ]);
  });
});
