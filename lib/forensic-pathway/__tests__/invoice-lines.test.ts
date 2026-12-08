import { describe, expect, it } from "vitest";
import {
  buildForensicInvoice,
  FORENSIC_DEFAULT_TERMS_DAYS,
  FORENSIC_MIN_LABOUR_HOURS,
  FORENSIC_MINIMUM_CHARGE_CENTS,
} from "../invoice-lines";

const base = {
  visits: [] as { date: string; dayType: "weekday" | "saturday"; hoursWorked: number; afterHoursCallOutHours?: number }[],
  afdDays: 0,
  afdFilterQty: 0,
  dehumidifierDays: 0,
};

const line = (inv: ReturnType<typeof buildForensicInvoice>, code: string) =>
  inv.lines.find((l) => l.code === code);

describe("buildForensicInvoice", () => {
  it("bills at least 4 hours of labour for every visit", () => {
    const inv = buildForensicInvoice({
      ...base,
      visits: [{ date: "2026-12-04", dayType: "weekday", hoursWorked: 2 }],
    });
    expect(FORENSIC_MIN_LABOUR_HOURS).toBe(4);
    expect(line(inv, "LABOUR_WEEKDAY")?.quantity).toBe(4);
    expect(line(inv, "LABOUR_WEEKDAY")?.amountCents).toBe(4 * 8500);
  });

  it("applies the 4 hour minimum to each visit, not to the job total", () => {
    const inv = buildForensicInvoice({
      ...base,
      visits: [
        { date: "2026-12-04", dayType: "weekday", hoursWorked: 1 },
        { date: "2026-12-07", dayType: "weekday", hoursWorked: 6 },
      ],
    });
    expect(line(inv, "LABOUR_WEEKDAY")?.quantity).toBe(10);
  });

  it("charges Saturday labour at its own rate", () => {
    const inv = buildForensicInvoice({
      ...base,
      visits: [{ date: "2026-12-05", dayType: "saturday", hoursWorked: 5 }],
    });
    expect(line(inv, "LABOUR_SATURDAY")?.amountCents).toBe(5 * 15000);
  });

  it("prices AFD and dehumidifier hire at $100 per day", () => {
    const inv = buildForensicInvoice({ ...base, afdDays: 3, dehumidifierDays: 2 });
    expect(line(inv, "AFD_HIRE")?.amountCents).toBe(30000);
    expect(line(inv, "DEHUMIDIFIER_HIRE")?.amountCents).toBe(20000);
  });

  it("lets a rate override win, so the AFD cap change can flow through", () => {
    const inv = buildForensicInvoice({ ...base, afdDays: 2, rates: { afdDailyCents: 12000 } });
    expect(line(inv, "AFD_HIRE")?.unitCents).toBe(12000);
  });

  it("carries the tip fee as a pass-through at cost with the Council wording", () => {
    const inv = buildForensicInvoice({ ...base, tipFeeCents: 4321 });
    const tip = line(inv, "TIP_FEE");
    expect(tip?.passThrough).toBe(true);
    expect(tip?.amountCents).toBe(4321);
    expect(tip?.description).toMatch(/Council/);
    expect(tip?.description).toMatch(/at cost/i);
  });

  it("adds one minimum-charge adjustment when the subtotal is under $2,500", () => {
    const inv = buildForensicInvoice({
      ...base,
      visits: [{ date: "2026-12-04", dayType: "weekday", hoursWorked: 4 }],
    });
    expect(FORENSIC_MINIMUM_CHARGE_CENTS).toBe(250000);
    const adj = line(inv, "MINIMUM_CHARGE_ADJUSTMENT");
    expect(adj?.amountCents).toBe(250000 - 4 * 8500);
    expect(inv.chargeableSubtotalCents).toBe(250000);
  });

  it("adds no adjustment when the subtotal already reaches $2,500", () => {
    const inv = buildForensicInvoice({
      ...base,
      visits: [
        { date: "2026-12-04", dayType: "weekday", hoursWorked: 24 },
        { date: "2026-12-07", dayType: "weekday", hoursWorked: 24 },
      ],
    });
    expect(line(inv, "MINIMUM_CHARGE_ADJUSTMENT")).toBeUndefined();
  });

  it("does not let a tip fee pay for the minimum charge", () => {
    const inv = buildForensicInvoice({ ...base, tipFeeCents: 300000 });
    expect(line(inv, "MINIMUM_CHARGE_ADJUSTMENT")?.amountCents).toBe(250000);
  });

  it("adds AU GST at 10% through the single GST owner", () => {
    const inv = buildForensicInvoice({ ...base, tipFeeCents: 10000 });
    const sub = inv.chargeableSubtotalCents + 10000;
    expect(inv.subtotalExGstCents).toBe(sub);
    expect(inv.gstCents).toBe(Math.round(sub * 0.1));
    expect(inv.totalIncGstCents).toBe(sub + inv.gstCents);
  });

  it("uses 15% for a New Zealand job", () => {
    const au = buildForensicInvoice({ ...base });
    const nz = buildForensicInvoice({ ...base, country: "NZ" });
    expect(nz.gstCents).toBe(Math.round(nz.subtotalExGstCents * 0.15));
    expect(nz.gstCents).toBeGreaterThan(au.gstCents);
  });

  it("defaults to 14 day terms", () => {
    expect(FORENSIC_DEFAULT_TERMS_DAYS).toBe(14);
    expect(buildForensicInvoice({ ...base }).termsDays).toBe(14);
  });

  it("refuses negative quantities and fractional cents", () => {
    expect(() => buildForensicInvoice({ ...base, afdDays: -1 })).toThrow();
    expect(() => buildForensicInvoice({ ...base, tipFeeCents: 10.5 })).toThrow();
  });

  it("is the single source of lines for both estimate and invoice", () => {
    const input = { ...base, afdDays: 1 };
    expect(buildForensicInvoice(input).lines).toEqual(buildForensicInvoice(input).lines);
  });
});

describe("buildForensicInvoice input validation (review round 1)", () => {
  const visit = { date: "2026-12-04", dayType: "weekday" as const, hoursWorked: 24 };
  it("accepts the unaltered visit the refusal cases start from", () => {
    expect(() => buildForensicInvoice({ ...base, visits: [visit] })).not.toThrow();
  });
  it.each([
    ["negative rate", { visits: [visit], rates: { labourWeekdayPerHourCents: -10000 } }],
    ["NaN rate", { visits: [visit], rates: { labourWeekdayPerHourCents: Number.NaN } }],
    ["fractional-cent rate", { visits: [visit], rates: { afdDailyCents: 0.5 } }],
    ["unsafe tip", { tipFeeCents: Number.MAX_SAFE_INTEGER + 1 }],
    ["unsafe hours", { visits: [{ ...visit, hoursWorked: Number.MAX_SAFE_INTEGER }] }],
    ["half an each item", { chemicalsQty: 0.5 }],
    ["half a day of hire", { afdDays: 0.5 }],
    ["Saturday date marked weekday", { visits: [{ date: "2026-12-05", dayType: "weekday" as const, hoursWorked: 4 }] }],
    ["Sunday date marked Saturday", { visits: [{ date: "2026-12-06", dayType: "saturday" as const, hoursWorked: 4 }] }],
    ["impossible date", { visits: [{ date: "2026-02-30", dayType: "weekday" as const, hoursWorked: 4 }] }],
    ["unknown day type", { visits: [{ ...visit, dayType: "sunday" as never }] }],
    ["unknown country", { country: "ZZ" as never }],
    ["zero terms", { termsDays: 0 }],
    ["odd hours step", { visits: [{ ...visit, hoursWorked: 4.1 }] }],
  ])("refuses %s", (_name, extra) => {
    expect(() => buildForensicInvoice({ ...base, ...extra })).toThrow();
  });

  it("accepts a Saturday date marked Saturday and quarter hours", () => {
    const inv = buildForensicInvoice({
      ...base,
      visits: [{ date: "2026-12-05", dayType: "saturday", hoursWorked: 4.25 }],
    });
    expect(inv.lines.find((l) => l.code === "LABOUR_SATURDAY")?.amountCents).toBe(4.25 * 15000);
  });

  it("reports the currency that matches the country", () => {
    expect(buildForensicInvoice({ ...base }).currency).toBe("AUD");
    expect(buildForensicInvoice({ ...base, country: "NZ" }).currency).toBe("NZD");
  });
});

describe("integer-only money (review round 2)", () => {
  it.each([
    ["a tip near the safe-integer limit", { tipFeeCents: 8188362958405454 }],
    ["a tip over $1,000,000", { tipFeeCents: 100_000_001 }],
    ["a rate over $1,000,000", { rates: { afdDailyCents: 100_000_001 } }],
  ])("refuses %s", (_name, extra) => {
    expect(() => buildForensicInvoice({ ...base, ...extra })).toThrow();
  });

  it.each([
    ["AU", 5, 25001],
    ["NZ", 10, 37502],
  ])("rounds half a cent of %s GST up, using whole numbers", (country, tip, gst) => {
    const inv = buildForensicInvoice({ ...base, tipFeeCents: tip, country: country as "AU" | "NZ" });
    expect(inv.gstCents).toBe(gst);
  });

  it("rounds a quarter-hour at an odd rate half-up to whole cents", () => {
    const inv = buildForensicInvoice({
      ...base,
      visits: [{ date: "2026-12-04", dayType: "weekday", hoursWorked: 4.25 }],
      rates: { labourWeekdayPerHourCents: 8502 },
    });
    expect(inv.lines.find((l) => l.code === "LABOUR_WEEKDAY")?.amountCents).toBe(36134);
  });
});

describe("invoice limits (founder ruling on the pass rule, RA-8967)", () => {
  const visit = { date: "2026-12-04", dayType: "weekday" as const, hoursWorked: 24 };
  const millionDollarDays = (days: number) => ({
    ...base,
    afdDays: days,
    rates: { afdDailyCents: 100_000_000 },
  });

  it("accepts 366 visits and refuses 367", () => {
    const visits = (n: number) => Array.from({ length: n }, () => visit);
    expect(
      line(buildForensicInvoice({ ...base, visits: visits(366) }), "LABOUR_WEEKDAY")?.quantity,
    ).toBe(366 * 24);
    expect(() => buildForensicInvoice({ ...base, visits: visits(367) })).toThrow(/366 visits/);
  });

  it.each([
    ["hoursWorked", { hoursWorked: 24.25 }],
    ["afterHoursCallOutHours", { afterHoursCallOutHours: 24.25 }],
  ])("refuses more than 24 %s on one visit", (field, extra) => {
    expect(() =>
      buildForensicInvoice({ ...base, visits: [{ ...visit, ...extra }] }),
    ).toThrow(new RegExp(`${field} .*to 24`));
  });

  it("accepts 24 call-out hours on one visit", () => {
    const inv = buildForensicInvoice({
      ...base,
      visits: [{ ...visit, afterHoursCallOutHours: 24 }],
    });
    expect(line(inv, "CALL_OUT")?.quantity).toBe(24);
  });

  it("accepts a subtotal of exactly $10,000,000 and refuses one cent more", () => {
    expect(buildForensicInvoice(millionDollarDays(10)).subtotalExGstCents).toBe(1_000_000_000);
    expect(() => buildForensicInvoice({ ...millionDollarDays(10), tipFeeCents: 1 })).toThrow(
      /\$10,000,000/,
    );
    expect(() => buildForensicInvoice(millionDollarDays(11))).toThrow(/\$10,000,000/);
  });

  it.each([
    ["AU", 99_999_995, 10n],
    ["AU", 100_000_000, 10n],
    ["NZ", 99_999_990, 15n],
    ["NZ", 99_999_999, 15n],
    ["NZ", 100_000_000, 15n],
  ])("matches exact %s GST at the top of the range (tip %i)", (country, tip, rate) => {
    const inv = buildForensicInvoice({
      ...millionDollarDays(9),
      tipFeeCents: tip,
      country: country as "AU" | "NZ",
    });
    const subtotal = BigInt(900_000_000 + tip);
    const gst = (subtotal * rate + 50n) / 100n;
    expect(BigInt(inv.gstCents)).toBe(gst);
    expect(BigInt(inv.totalIncGstCents)).toBe(subtotal + gst);
  });
});
