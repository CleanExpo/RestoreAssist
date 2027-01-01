import { beforeEach, describe, expect, it, vi } from "vitest";

const m = vi.hoisted(() => ({
  settings: vi.fn(),
  ownerNow: vi.fn(),
  ownerThen: vi.fn(),
}));
vi.mock("@/lib/prisma", () => ({
  prisma: { businessPaymentSettings: { findUnique: m.settings } },
}));
vi.mock("@/lib/organization-credits", () => ({
  getOrganizationOwner: m.ownerNow,
  getResourceTenantOwner: m.ownerThen,
}));

import { howToPayForInvoice, howToPayLines, validatePaymentSettings } from "../payment-settings";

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

  it("puts each line of the instructions on its own line", () => {
    const lines = howToPayLines({
      acceptedMethods: [],
      bankAccountName: null,
      bankBsb: null,
      bankAccountNumber: null,
      payId: null,
      instructions: "Quote the invoice number.\r\n\r\nCall before paying cash.\n",
    });
    expect(lines).toEqual(["Quote the invoice number.", "Call before paying cash."]);
  });
});

// RA-9211: bank details of the wrong business send the client's money to it.
describe("howToPayForInvoice", () => {
  const createdAt = new Date("2026-11-01T00:00:00Z");
  const invoice = { userId: "staff", createdAt, invoiceNumber: "INV-7", status: "SENT", amountDue: 100 };
  beforeEach(() => {
    vi.clearAllMocks();
    m.ownerNow.mockResolvedValue("owner_now");
    m.ownerThen.mockResolvedValue("owner_then");
    m.settings.mockImplementation(async ({ where }: { where: { userId: string } }) => ({
      acceptedMethods: ["BANK_TRANSFER"],
      bankAccountName: where.userId,
      bankBsb: "064000",
      bankAccountNumber: "1",
      payId: null,
      instructions: null,
    }));
  });

  it("uses the business that raised the invoice, not where its author works now", async () => {
    const lines = await howToPayForInvoice(invoice);
    expect(m.ownerThen).toHaveBeenCalledWith("staff", createdAt);
    expect(lines).toContain("Account name: owner_then");
    expect(lines.join()).not.toContain("owner_now");
  });

  it("prints nothing when the business cannot be proven", async () => {
    m.ownerThen.mockResolvedValue(null);
    expect(await howToPayForInvoice(invoice)).toEqual([]);
    expect(m.settings).not.toHaveBeenCalled();
  });

  it.each([
    ["PAID", 0],
    ["DRAFT", 100],
    ["CANCELLED", 100],
    ["WRITTEN_OFF", 100],
    ["REFUNDED", 100],
  ])("asks for no money on a %s invoice", async (status, amountDue) => {
    expect(await howToPayForInvoice({ ...invoice, status, amountDue })).toEqual([]);
  });
});

describe("validatePaymentSettings refuses rather than shortens (RA-9211)", () => {
  const good = { acceptedMethods: ["BANK_TRANSFER"], bankAccountNumber: "12345678" };
  it.each([
    ["instructions", "x".repeat(501)],
    ["payId", "x".repeat(121)],
    ["bankAccountName", "x".repeat(121)],
    ["bankAccountNumber", 12345678],
  ])("refuses %s that does not fit or is not text", (field, value) => {
    expect(validatePaymentSettings({ ...good, [field]: value }).ok).toBe(false);
  });

  it("keeps a full-length note whole", () => {
    const note = "x".repeat(500);
    const r = validatePaymentSettings({ ...good, instructions: ` ${note} ` });
    expect(r.ok && r.value.instructions).toBe(note);
  });
});
