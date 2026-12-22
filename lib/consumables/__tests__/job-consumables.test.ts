import { describe, expect, it } from "vitest";
import {
  CONSUMABLE_LINE_CATEGORY,
  RECEIPT_LINE_CATEGORY,
  parseConsumablesList,
  parseReceiptInput,
  parseUsageInput,
  rateFor,
  suggestJobItemLines,
} from "../job-consumables";

const listJson = JSON.stringify({
  fees: [{ name: "Call out", value: 120 }],
  consumables: [
    { name: "Bin bags (roll)", value: 12.5 },
    { name: "  Duct tape ", value: 8 },
    { name: "Bad", value: -1 },
    { name: "", value: 3 },
  ],
});

describe("the consumables list lives in the pricing config", () => {
  it("reads only the consumables category, in cents, dropping bad rows", () => {
    expect(parseConsumablesList(listJson)).toEqual([
      { name: "Bin bags (roll)", rateCents: 1250 },
      { name: "Duct tape", rateCents: 800 },
    ]);
    expect(parseConsumablesList(null)).toEqual([]);
    expect(parseConsumablesList("not json")).toEqual([]);
  });

  it("matches a name regardless of case and spacing; an unlisted item has no rate", () => {
    const list = parseConsumablesList(listJson);
    expect(rateFor(list, "duct   TAPE")).toBe(800);
    expect(rateFor(list, "Gloves")).toBeNull();
  });
});

describe("input parsing", () => {
  it("refuses a blank name or a quantity of zero", () => {
    expect(parseUsageInput({ name: " ", quantity: 1 }).ok).toBe(false);
    expect(parseUsageInput({ name: "Tape", quantity: 0 }).ok).toBe(false);
    expect(parseUsageInput({ name: "Tape", quantity: 2.5 })).toEqual({
      ok: true,
      value: { name: "Tape", quantity: 2.5, siteVisitId: null },
    });
  });

  it("takes a receipt amount in dollars as cents, GST included unless said otherwise", () => {
    const r = parseReceiptInput({ description: "Tip fee", amount: 85.05 });
    expect(r.ok && r.value.amountCents).toBe(8505);
    expect(r.ok && r.value.gstIncluded).toBe(true);
    expect(parseReceiptInput({ description: "Tip fee", amount: 0 }).ok).toBe(false);
    expect(parseReceiptInput({ description: "", amount: 5 }).ok).toBe(false);
  });
});

describe("suggested lines", () => {
  const usage = (o: Partial<{ id: string; name: string; quantity: number; unitRateCents: number | null; billedInvoiceId: string | null }>) => ({
    id: "u1", name: "Bin bags", quantity: 3, unitRateCents: 1250, billedInvoiceId: null, ...o,
  });
  const receipt = (o: Partial<{ id: string; amountCents: number; gstIncluded: boolean; billedInvoiceId: string | null }>) => ({
    id: "r1", description: "Tip fee", supplier: "Council", amountCents: 8505, gstIncluded: true, billedInvoiceId: null, ...o,
  });

  it("prices a consumable at the business's rate plus GST", () => {
    const { lines } = suggestJobItemLines({ usages: [usage({})], receipts: [], gstRatePercent: 10 });
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatchObject({ category: CONSUMABLE_LINE_CATEGORY, subtotal: 3750, gstAmount: 375, total: 4125 });
  });

  it("passes a receipt through at exactly what was paid, for every cent amount", () => {
    for (let cents = 1; cents <= 3000; cents++) {
      for (const rate of [10, 15]) {
        const { lines } = suggestJobItemLines({ usages: [], receipts: [receipt({ amountCents: cents })], gstRatePercent: rate });
        expect(lines.reduce((s, l) => s + l.total, 0)).toBe(cents);
        expect(lines.every((l) => l.isPassThrough && l.category === RECEIPT_LINE_CATEGORY)).toBe(true);
      }
    }
  });

  it("a receipt without GST is billed without GST", () => {
    const { lines } = suggestJobItemLines({ usages: [], receipts: [receipt({ gstIncluded: false })], gstRatePercent: 10 });
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatchObject({ gstRate: 0, gstAmount: 0, total: 8505 });
  });

  it("never suggests what is already billed, and never guesses a missing rate", () => {
    const { lines, unpriced } = suggestJobItemLines({
      usages: [usage({ id: "billed", billedInvoiceId: "inv" }), usage({ id: "nr", name: "Gloves", unitRateCents: null })],
      receipts: [receipt({ billedInvoiceId: "inv" })],
      gstRatePercent: 10,
    });
    expect(lines).toHaveLength(0);
    expect(unpriced.map((u) => u.id)).toEqual(["nr"]);
  });
});

describe("reconcileJobItemSources", () => {
  const line = (k: string | null, id: string | null) => ({ description: "x", jobItemSourceKind: k, jobItemSourceId: id });
  it("releases items with no line left and keeps the rest", async () => {
    const { reconcileJobItemSources } = await import("../job-consumables");
    const r = reconcileJobItemSources(
      [line("consumable", "u1"), line("receipt", "r1"), line("receipt", "r1"), line("consumable", "u2")],
      [line("receipt", "r1"), line("consumable", "u2")],
    );
    expect(r.release).toEqual({ consumableIds: ["u1"], receiptIds: [] });
    expect(r.keptLines.map((l) => l.jobItemSourceId)).toEqual(["r1", "u2"]);
  });
  it("drops a link that wasn't on the invoice before, and releases nothing unlinked", async () => {
    const { reconcileJobItemSources } = await import("../job-consumables");
    const r = reconcileJobItemSources([line(null, null)], [line("consumable", "forged")]);
    expect(r.keptLines[0]).toMatchObject({ jobItemSourceKind: null, jobItemSourceId: null });
    expect(r.release).toEqual({ consumableIds: [], receiptIds: [] });
  });
});
