import { describe, expect, it } from "vitest";
import { computeEstimateTotals } from "@/lib/estimate/totals";
import { buildForensicInvoice } from "@/lib/forensic-pathway/invoice-lines";
import {
  FORENSIC_ESTIMATE_PARAMS,
  forensicEstimateLines,
  forensicEstimateWarnings,
  parseForensicFill,
  type ForensicFillForm,
} from "@/lib/forensic-pathway/estimate-fill";

// 2026-12-05 is a Saturday, 2026-12-07 a Monday, 2026-12-06 a Sunday.
const form: ForensicFillForm = {
  visits: [
    { date: "2026-12-05", hours: "2", callOutHours: "1.5" },
    { date: "2026-12-07", hours: "4.25", callOutHours: "" },
  ],
  chemicalsQty: "1",
  foggerQty: "1",
  ozoneQty: "1",
  materialsQty: "1",
  afdDays: "2",
  afdFilterQty: "1",
  dehumidifierDays: "2",
  tipFee: "160.00",
};

const input = () => parseForensicFill(form);
const screenDefaults = {
  overheadsPercent: 15,
  profitPercent: 20,
  profitAppliedAfter: true,
  contingencyPercent: 10,
  escalationPercent: 0,
  roundTo: 5,
};
const saveTotals = (lines: ReturnType<typeof forensicEstimateLines>) =>
  computeEstimateTotals(
    lines,
    null,
    { ...screenDefaults, ...FORENSIC_ESTIMATE_PARAMS },
    10,
  ).totals;

describe("forensic estimate fill", () => {
  it("reads the form into the builder's input", () => {
    expect(input()).toEqual({
      visits: [
        { date: "2026-12-05", dayType: "saturday", hoursWorked: 2, afterHoursCallOutHours: 1.5 },
        { date: "2026-12-07", dayType: "weekday", hoursWorked: 4.25, afterHoursCallOutHours: 0 },
      ],
      chemicalsQty: 1,
      foggerQty: 1,
      ozoneQty: 1,
      materialsQty: 1,
      afdDays: 2,
      afdFilterQty: 1,
      dehumidifierDays: 2,
      tipFeeCents: 14545,
    });
  });

  it("puts every builder line on the estimate at its own price", () => {
    const built = buildForensicInvoice(input());
    const lines = forensicEstimateLines(input());
    expect(lines.map((l) => [l.code, l.qty, l.rate, l.subtotal])).toEqual(
      built.lines.map((l) => [
        `FORENSIC_${l.code}`,
        l.quantity,
        l.unitCents / 100,
        l.amountCents / 100,
      ]),
    );
    for (const l of lines) {
      expect([l.category, l.description, l.unit].every((v) => v.length > 0)).toBe(true);
    }
  });

  it("saves to the builder's ex GST subtotal: no markup, no rounding", () => {
    const built = buildForensicInvoice(input());
    const totals = saveTotals(forensicEstimateLines(input()));
    expect(totals.subtotalExGST).toBe(built.subtotalExGstCents / 100);
    expect([totals.overheads, totals.profit, totals.contingency, totals.escalation]).toEqual([0, 0, 0, 0]);
  });

  // The receipt shows GST included, and the estimate adds GST to every line.
  it.each([
    ["160", 160],
    ["160.00", 160],
    ["1", 1],
    ["0.05", 0.05],
    ["99.99", 99.99],
  ])("charges a tip fee paid as $%s once for GST, not twice", (tipFee, paid) => {
    const tip = forensicEstimateLines(parseForensicFill({ ...form, tipFee })).find(
      (l) => l.code === "FORENSIC_TIP_FEE",
    )!;
    const cents = Math.round(tip.subtotal * 100);
    // The invoice's own line rule: GST rounded on each line.
    const charged = cents + Math.round(cents * 0.1);
    expect(Math.abs(charged - Math.round(paid * 100))).toBeLessThanOrEqual(1);
  });

  // Founder ruling 08/12/2026: until RA-9003, the saved estimate may differ from
  // "total without the tip, plus the receipt" by one cent, never more.
  it.each([
    ["at the minimum charge", [{ date: "2026-12-07", hours: "4", callOutHours: "" }]],
    [
      "above it, on part cents",
      [
        { date: "2026-12-07", hours: "23.75", callOutHours: "" },
        { date: "2026-12-08", hours: "24", callOutHours: "" },
      ],
    ],
  ])("keeps the saved total within a cent of the tip receipt %s", (_name, visits) => {
    const savedCents = (tipFee: string) =>
      Math.round(
        saveTotals(forensicEstimateLines(parseForensicFill({ ...form, visits, tipFee })))
          .totalIncGST * 100,
      );
    const withoutTip = savedCents("");
    const receipts = [...Array.from({ length: 2000 }, (_, i) => i + 1), 16000, 16010, 99999];
    const misses = receipts.filter(
      (paid) => Math.abs(savedCents((paid / 100).toFixed(2)) - withoutTip - paid) > 1,
    );
    expect(misses).toEqual([]);
  });

  it("holds the minimum charge through the save calculation", () => {
    const small = parseForensicFill({
      visits: [{ date: "2026-12-07", hours: "1", callOutHours: "" }],
      chemicalsQty: "",
      foggerQty: "",
      ozoneQty: "",
      materialsQty: "",
      afdDays: "",
      afdFilterQty: "",
      dehumidifierDays: "",
      tipFee: "",
    });
    const totals = saveTotals(forensicEstimateLines(small));
    expect(totals.subtotalExGST).toBe(2500);
    expect(totals.totalIncGST).toBe(2750);
  });

  it.each([
    ["no visit", { visits: [] }, /at least one visit/i],
    ["blank hours", { visits: [{ date: "2026-12-07", hours: "", callOutHours: "" }] }, /hours/i],
    ["a Sunday", { visits: [{ date: "2026-12-06", hours: "4", callOutHours: "" }] }, /Sunday/],
    ["part of a day of hire", { afdDays: "1.5" }, /whole number/i],
    ["a negative count", { foggerQty: "-1" }, /whole number/i],
    ["a tip fee with three decimals", { tipFee: "10.005" }, /tip fee/i],
    ["a tip fee in words", { tipFee: "ten" }, /tip fee/i],
  ])("refuses %s", (_name, change, message) => {
    expect(() => forensicEstimateLines(parseForensicFill({ ...form, ...change }))).toThrow(message);
  });
});

describe("forensic estimate warnings", () => {
  const params = { ...screenDefaults, ...FORENSIC_ESTIMATE_PARAMS };
  const small = () =>
    forensicEstimateLines({
      visits: [{ date: "2026-12-07", dayType: "weekday", hoursWorked: 4 }],
      afdDays: 0,
      afdFilterQty: 0,
      dehumidifierDays: 0,
      tipFeeCents: 20000,
    });

  it("says nothing about a freshly filled estimate", () => {
    expect(forensicEstimateWarnings(small(), null, params)).toEqual([]);
    expect(forensicEstimateWarnings(forensicEstimateLines(input()), null, params)).toEqual([]);
  });

  it("warns when a removed line takes the estimate below the minimum", () => {
    const lines = small().filter((l) => l.code !== "FORENSIC_MINIMUM_CHARGE_ADJUSTMENT");
    expect(forensicEstimateWarnings(lines, null, params).join(" ")).toMatch(/below the \$2,500/);
  });

  it("warns when an added line leaves the adjustment too large", () => {
    const lines = [...small(), { code: "CUST-9", qty: 1, rate: 100, subtotal: 100 }];
    expect(forensicEstimateWarnings(lines, null, params).join(" ")).toMatch(/adjustment/i);
  });

  it("warns when a markup or rounding is switched back on", () => {
    expect(forensicEstimateWarnings(small(), null, screenDefaults).join(" ")).toMatch(/markup|rounding/i);
    expect(
      forensicEstimateWarnings(small(), null, { ...params, roundTo: 5 }).join(" "),
    ).toMatch(/rounding/i);
  });

  it("says nothing about an estimate that was never filled from the list", () => {
    expect(
      forensicEstimateWarnings([{ code: "CUST-1", qty: 1, rate: 5, subtotal: 5 }], null, screenDefaults),
    ).toEqual([]);
  });
});
