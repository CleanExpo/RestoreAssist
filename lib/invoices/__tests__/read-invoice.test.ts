import { describe, expect, it } from "vitest";
import { getGstTreatment } from "@/lib/gst-rules";
import { lineItemsError } from "../line-items-error";
import { mergeAdjustments, NO_ADJUSTMENTS } from "../merge-adjustments";
import { NextRequest } from "next/server";
import {
  InvoiceInputError,
  checkCurrency,
  checkDueDate,
  checkEstimateLines,
  readDate,
  readDay,
  readEmail,
  readId,
  readLines,
  readText,
} from "../read-invoice";
import { zonedDay } from "@/lib/locale/zoned-day";
import { MAX_CENTS, validateAdjustments } from "../validate-adjustments";

const AU = getGstTreatment("AU");
const line = { description: "Drying", quantity: 2, unitPrice: 12375 };

describe("readLines", () => {
  it("reads numbers and text that is nothing but a number", () => {
    const { lines, subtotalExGST, gstAmount } = readLines(
      [line, { ...line, quantity: "0.5", unitPrice: "100", gstRate: "0" }],
      AU,
    );
    expect(lines.map(({ fields }) => [fields.quantity, fields.unitPrice, fields.gstRate])).toEqual([
      [2, 12375, 10],
      [0.5, 100, 0],
    ]);
    expect([subtotalExGST, gstAmount]).toEqual([24800, 2475]);
  });

  it.each([
    ["quantity", "2hours"],
    ["quantity", true],
    ["quantity", [2]],
    ["quantity", ""],
    ["quantity", null],
    ["quantity", Infinity],
    ["quantity", "Infinity"],
    ["quantity", -1],
    ["unitPrice", "123.75c"],
    ["unitPrice", "1e3"],
    ["unitPrice", [100]],
    ["unitPrice", undefined],
    ["unitPrice", -1],
    ["gstRate", 15],
    ["gstRate", 5],
    ["gstRate", true],
    ["gstRate", "ten"],
    ["description", undefined],
    ["description", "  "],
    ["description", 7],
    ["category", 7],
    ["id", 7],
    ["estimateLineItemId", {}],
  ])("refuses %s %o and names the line", (field, value) => {
    let refusal: unknown;
    try {
      readLines([line, { ...line, [field]: value }], AU);
    } catch (error) {
      refusal = error;
    }
    expect(refusal).toBeInstanceOf(InvoiceInputError);
    expect((refusal as Error).message).toMatch(new RegExp(`^Line item 2: ${field}`));
  });

  it.each([[[]], [{}], [null], ["x"], [[null]], [[[]]]])("refuses %o as the lines", (value) => {
    expect(() => readLines(value, AU)).toThrow(InvoiceInputError);
  });

  it("lets only a saved Rounding line be negative, by no more than it was, and never the whole", () => {
    const rounding = { id: "r", description: "Rounding", category: "Rounding", quantity: 1, unitPrice: -50 };
    const was = new Map([["r", -50]]);
    expect(readLines([line, rounding], AU, { savedRounding: was }).subtotalExGST).toBe(24700);
    expect(() => readLines([rounding], AU, { savedRounding: was })).toThrow(/less than zero/);
    for (const wrong of [
      { ...rounding, id: undefined },
      { ...rounding, id: "other" },
      { ...rounding, unitPrice: -51 },
      { ...rounding, quantity: 2 },
      { ...rounding, category: "Labour" },
    ]) {
      expect(() => readLines([line, wrong], AU, { savedRounding: was })).toThrow(/whole cents/);
    }
    // One saved above zero cannot be turned into a discount.
    expect(() => readLines([line, rounding], AU, { savedRounding: new Map([["r", 40]]) })).toThrow(/whole cents/);
  });

  it("takes no part of a cent and no quantity of nothing", () => {
    expect(() => readLines([{ ...line, unitPrice: 1099.9 }], AU)).toThrow(/whole cents/);
    expect(() => readLines([{ ...line, quantity: 0 }], AU)).toThrow(/above 0/);
    expect(() => readLines([{ ...line, unitPrice: Infinity }], AU)).toThrow(/whole cents/);
    expect(() => readLines([{ ...line, quantity: "1e999" }], AU)).toThrow(/above 0/);
  });

  it("reads an id left blank as no id", () => {
    expect(readLines([{ ...line, id: "", estimateLineItemId: "" }], AU).lines[0]).toMatchObject({
      id: null,
      fields: { estimateLineItemId: null },
    });
    expect([readId("", "clientId"), readId(" ", "clientId"), readId(null, "clientId")]).toEqual([null, null, null]);
    expect(readId(undefined, "clientId")).toBeUndefined();
    expect(readId(" c_1 ", "clientId")).toBe("c_1");
  });

  it("refuses a line too large to store, whatever a discount would take off", () => {
    expect(() => readLines([{ ...line, quantity: 1, unitPrice: MAX_CENTS }], AU)).toThrow(/too large/);
    // Its price alone cannot be stored, though the line comes to nothing.
    expect(() => readLines([{ ...line, quantity: 0.000001, unitPrice: MAX_CENTS + 1 }], AU)).toThrow(
      /too large/,
    );
    expect(
      readLines([{ ...line, quantity: 1, unitPrice: MAX_CENTS, gstRate: 0 }], AU).subtotalExGST,
    ).toBe(MAX_CENTS);
  });
});

describe("the other fields", () => {
  it("reads an address an email can go to, and refuses anything else", () => {
    expect(readEmail(" a.b+c@mail.example.com.au ", "customerEmail")).toBe("a.b+c@mail.example.com.au");
    for (const wrong of ["", "a", "a@b", "a@b.", "a@.com", "a b@c.com", "a@b.com, c@d.com", "A <a@b.com>"]) {
      expect(() => readEmail(wrong, "customerEmail"), wrong).toThrow(/email address/);
    }
  });

  it("reads a day on the calendar and refuses anything else", () => {
    expect(readDate("2028-02-29", "dueDate")).toEqual(new Date("2028-02-29"));
    expect(readDate("2026-12-31T02:00:00.000Z", "dueDate")).toEqual(
      new Date("2026-12-31T02:00:00.000Z"),
    );
    for (const blank of [undefined, null, ""]) expect(readDate(blank, "dueDate")).toBeUndefined();
    for (const wrong of ["2026-02-30", "2026-13-01", "tomorrow", "31/12/2026", 5, true, "2026-12-31Tx"]) {
      expect(() => readDate(wrong, "dueDate"), String(wrong)).toThrow(/dueDate must be a date/);
    }
  });

  it("refuses text that is not text, and another currency", () => {
    expect(readText("a", "notes")).toBe("a");
    expect(readText(null, "notes")).toBeNull();
    expect(() => readText({ a: 1 }, "notes")).toThrow(/notes must be text/);
    expect(() => checkCurrency("NZD", "AUD")).toThrow(/This invoice is in AUD/);
    checkCurrency("AUD", "AUD");
    checkCurrency(undefined, "AUD");
  });

  it("takes an estimate line only from the invoice's own estimate", async () => {
    const db = {
      estimateLineItem: {
        count: async ({ where }: { where: { id: { in: string[] }; estimateId: string } }) =>
          where.id.in.filter((id) => id.startsWith(where.estimateId)).length,
      },
    };
    await checkEstimateLines(db, ["a1", "a2", "a1", null, undefined], "a");
    await checkEstimateLines(db, [null], null);
    await expect(checkEstimateLines(db, ["a1", "b1"], "a")).rejects.toThrow(InvoiceInputError);
    await expect(checkEstimateLines(db, ["a1"], null)).rejects.toThrow(InvoiceInputError);
  });
});

describe("discount and shipping", () => {
  const request = new NextRequest("http://localhost");
  it.each([true, [100], {}, "100c", "1e2", NaN])("never makes an amount of %o", (value) => {
    for (const field of ["discountAmount", "discountPercentage", "shippingAmount"] as const) {
      expect(validateAdjustments(request, { [field]: value }, 100_000)?.status).toBe(400);
      expect(mergeAdjustments(NO_ADJUSTMENTS, { [field]: value })[field]).toBeNaN();
    }
  });
  it("reads numbers, their text and an emptied field", () => {
    expect(validateAdjustments(request, { discountAmount: "100", shippingAmount: "" }, 100)).toBeNull();
    expect(mergeAdjustments(NO_ADJUSTMENTS, { discountAmount: "100", shippingAmount: "" })).toEqual({
      discountAmount: 100,
      discountPercentage: null,
      shippingAmount: null,
    });
  });
});

it("names a line on the form whose quantity has no end", () => {
  expect(lineItemsError([{ ...line, quantity: Infinity }])).toMatch(/Line 1 needs a quantity/);
});

it.each(["12345678901234567890", "0.1234567890123456", 2 ** 53, -(2 ** 53), "9".repeat(400)])(
  "refuses %s, which a number can't hold, as a quantity",
  (quantity) => {
    expect(() => readLines([{ ...line, quantity }], AU)).toThrow(/^Line item 1: quantity/);
  },
);

it("reads padded text as the number it is", () => {
  const { lines } = readLines([{ ...line, quantity: "0002.50000000000000000", unitPrice: "00100" }], AU);
  expect(lines[0].fields).toMatchObject({ quantity: 2.5, unitPrice: 100 });
});

it.each(["a@-example.com", "a@example-.com", "a@exa_mple.com", "a@example.c!m", "a@(example).com"])(
  "refuses %s as an address",
  (email) => expect(() => readEmail(email, "customerEmail")).toThrow(InvoiceInputError),
);

it.each(["a@ex-ample.com.au", "o'b+1@1st.example", "a@b\u00fccher.example"])("takes %s as an address", (email) =>
  expect(readEmail(email, "customerEmail")).toBe(email),
);

it.each([".a@b.example", "a.@b.example", "a..b@c.example"])("does not take %s as an address", (email) =>
  expect(() => readEmail(email, "customerEmail")).toThrow(InvoiceInputError),
);
it("takes a dot inside the name", () =>
  expect(readEmail("a.b.c@d.example", "customerEmail")).toBe("a.b.c@d.example"));

it("does not move 24:00 to the next day", () =>
  expect(() => readDate("2026-12-31T24:00:00Z", "dueDate")).toThrow(InvoiceInputError));

it("refuses a due date before the invoice's own, whatever the time", () => {
  const [early, late, before] = ["2026-12-31T01:00:00Z", "2026-12-31T22:00:00Z", "2026-12-30T22:00:00Z"].map((at) => new Date(at));
  expect(() => checkDueDate(late, early)).not.toThrow();
  expect(() => checkDueDate(early, before)).toThrow(/before the invoice date/);
});

describe("the day on an invoice", () => {
  it("is the one written down, whatever time and zone come after it", () => {
    expect(readDay("2026-12-10T00:00:00+10:00", "invoiceDate")).toEqual(new Date("2026-12-10T00:00:00Z"));
    expect(readDay("2026-12-10", "invoiceDate")).toEqual(new Date("2026-12-10T00:00:00Z"));
    expect(readDay("", "invoiceDate")).toBeUndefined();
    const day = (value: string) => readDay(value, "dueDate")!;
    expect(() => checkDueDate(day("2026-12-10T00:00:00+10:00"), day("2026-12-09T19:00:00+10:00"))).toThrow(
      InvoiceInputError,
    );
  });

  it("is today where the business is when none was given", () => {
    const at = new Date("2026-12-31T14:30:00Z");
    const on = (country: string, timezone: string) => zonedDay(at, { country, timezone }).toISOString().slice(0, 10);
    expect(on("AU", "Australia/Brisbane")).toBe("2027-01-01");
    expect(on("AU", "Australia/Perth")).toBe("2026-12-31");
    expect(on("NZ", "")).toBe("2027-01-01");
    expect(zonedDay(at, null)).toEqual(new Date("2027-01-01T00:00:00Z"));
  });
});

it.each(["a:b@example.test", "a(b)@example.test", "a\\b@example.test", "a[b]@example.test"])(
  "refuses %s, which no mail system takes",
  (email) => expect(() => readEmail(email, "customerEmail")).toThrow(InvoiceInputError),
);
it.each(["jo.o'mock+job@example.test", "jo_mock-1@example.test"])("takes %s", (email) =>
  expect(readEmail(email, "customerEmail")).toBe(email),
);

it.each([
  [`${"a".repeat(64)}@example.test`, true],
  [`${"a".repeat(65)}@example.test`, false],
  [`a@${"b".repeat(63)}.test`, true],
  [`a@${"b".repeat(64)}.test`, false],
  [`a@${`${"b".repeat(60)}.`.repeat(4)}test`, true],
  [`abcdefghijkl@${`${"b".repeat(60)}.`.repeat(4)}test`, false],
])("takes only an address a mail system can carry (%#)", (email, fits) => {
  if (fits) expect(readEmail(email, "customerEmail")).toBe(email);
  else expect(() => readEmail(email, "customerEmail")).toThrow(InvoiceInputError);
});

it.each(["0000-12-31", "0026-12-31"])("does not take %s for a date", (day) =>
  expect(() => readDay(day, "dueDate")).toThrow(InvoiceInputError),
);
