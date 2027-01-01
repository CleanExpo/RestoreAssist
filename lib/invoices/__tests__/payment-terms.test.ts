import { describe, expect, it } from "vitest";
import {
  depositCents,
  dueDateFor,
  resolveTerms,
  termsSentence,
  validateTerms,
} from "../payment-terms";
import { depositDeductionLine, depositFigures } from "../deposit-invoice";

const day = (s: string) => new Date(`${s}T00:00:00Z`);

describe("resolveTerms: job, then client, then business, then 30 days", () => {
  const business = { termsType: "NET_DAYS", depositPercent: null, netDays: 14 };
  const client = { termsType: "DEPOSIT", depositPercent: 50, netDays: 30 };
  const job = { termsType: "UPFRONT", depositPercent: null, netDays: null };
  it("uses the job's override first", () => {
    expect(resolveTerms({ job, client, business })).toMatchObject({ type: "UPFRONT", source: "job" });
  });
  it("then the client's own terms", () => {
    expect(
      resolveTerms({ job: { termsType: null, depositPercent: null, netDays: null }, client, business }),
    ).toMatchObject({ type: "DEPOSIT", depositPercent: 50, source: "client" });
  });
  it("then the business default", () => {
    expect(resolveTerms({ business })).toMatchObject({ type: "NET_DAYS", netDays: 14, source: "business" });
  });
  it("and 30 days from invoice when nothing is set", () => {
    expect(resolveTerms({})).toMatchObject({ type: "NET_DAYS", netDays: 30, source: "default" });
  });
  it("ignores a stored type it does not know", () => {
    expect(resolveTerms({ client: { termsType: "WEEKLY", depositPercent: null, netDays: 7 } }).source).toBe("default");
  });
});

describe("validateTerms", () => {
  it("lets a client or job leave terms blank to inherit", () => {
    expect(validateTerms({ termsType: "" }, true)).toMatchObject({ ok: true, value: { termsType: null } });
  });
  it("requires a whole deposit percentage from 1 to 99", () => {
    expect(validateTerms({ termsType: "DEPOSIT", depositPercent: 0 }, true).ok).toBe(false);
    expect(validateTerms({ termsType: "DEPOSIT", depositPercent: 100 }, true).ok).toBe(false);
    expect(validateTerms({ termsType: "DEPOSIT", depositPercent: 12.5 }, true).ok).toBe(false);
    expect(validateTerms({ termsType: "DEPOSIT", depositPercent: 50 }, true)).toMatchObject({
      ok: true,
      value: { depositPercent: 50, netDays: 30 },
    });
  });
  it("defaults days to pay to 30 and caps it at 180", () => {
    expect(validateTerms({ termsType: "NET_DAYS" }, true)).toMatchObject({ value: { netDays: 30 } });
    expect(validateTerms({ termsType: "NET_DAYS", netDays: 181 }, true).ok).toBe(false);
  });
  it("keeps the note of an agreement the restorer has with the client", () => {
    expect(
      validateTerms({ termsType: "NET_DAYS", netDays: 45, termsNote: " Per our 2026 panel agreement " }, true),
    ).toMatchObject({ value: { termsNote: "Per our 2026 panel agreement" } });
  });
  it("rejects an unknown terms type", () => {
    expect(validateTerms({ termsType: "WEEKLY" }, true).ok).toBe(false);
  });
});

describe("due dates and deposits", () => {
  const net30 = { type: "NET_DAYS" as const, depositPercent: null, netDays: 30, note: null };
  const deposit50 = { type: "DEPOSIT" as const, depositPercent: 50, netDays: 14, note: null };
  const upfront = { type: "UPFRONT" as const, depositPercent: null, netDays: 30, note: null };
  it("net days count from the invoice date", () => {
    expect(dueDateFor(net30, day("2026-12-17"))).toEqual(day("2027-01-16"));
  });
  it("a deposit invoice and an up-front invoice are due when issued", () => {
    expect(dueDateFor(deposit50, day("2026-12-17"), "deposit")).toEqual(day("2026-12-17"));
    expect(dueDateFor(upfront, day("2026-12-17"))).toEqual(day("2026-12-17"));
  });
  it("the balance after a deposit follows the net days", () => {
    expect(dueDateFor(deposit50, day("2026-12-17"), "final")).toEqual(day("2026-12-31"));
  });
  it("a deposit is the percentage of the total, to the cent", () => {
    expect(depositCents(123_457, deposit50)).toBe(61_729);
    expect(depositCents(123_457, net30)).toBe(0);
  });
  it("the deposit keeps the quote's GST share", () => {
    expect(depositFigures({ subtotalExGST: 1000, totalIncGST: 1100 }, deposit50)).toEqual({
      exGst: 50_000,
      gst: 5_000,
      incGst: 55_000,
    });
    expect(depositFigures({ subtotalExGST: 1000, totalIncGST: 1100 }, net30)).toBeNull();
  });
  it("the deduction line is the deposit, negative", () => {
    expect(
      depositDeductionLine(
        { invoiceNumber: "RA-2026-0001", subtotalExGST: 50_000, gstAmount: 5_000, totalIncGST: 55_000 },
        "OUTPUT",
      ),
    ).toMatchObject({ subtotal: -50_000, gstAmount: -5_000, total: -55_000, gstRate: 10, taxType: "OUTPUT" });
  });
});

describe("termsSentence", () => {
  it("reads plainly for each kind of terms", () => {
    expect(termsSentence({ type: "UPFRONT", depositPercent: null, netDays: 30, note: null })).toBe(
      "Payment in full is due before work starts.",
    );
    expect(termsSentence({ type: "NET_DAYS", depositPercent: null, netDays: 0, note: null })).toBe(
      "Payment is due on receipt of this invoice.",
    );
    expect(termsSentence({ type: "NET_DAYS", depositPercent: null, netDays: 30, note: "Ref: agreement A1." })).toBe(
      "Payment is due 30 days from the invoice date. Ref: agreement A1.",
    );
  });
});
