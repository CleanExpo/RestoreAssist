/**
 * Gap sweep 17/12/2026, item 1 — hire days and labour hours are counted in the
 * business's own timezone, never the server's.
 */
import { describe, expect, it } from "vitest";
import { hireDays, labourDayType, visitLabourHours } from "../hire-days";

const BNE = "Australia/Brisbane"; // UTC+10, no daylight saving
const SYD = "Australia/Sydney"; // UTC+11 in December

describe("hireDays", () => {
  it("a unit placed and removed the same local day is one day", () => {
    expect(hireDays(new Date("2026-12-14T23:00:00Z"), new Date("2026-12-15T06:00:00Z"), new Date(), BNE)).toBe(1);
  });

  it("Monday to Wednesday is two days, whatever the hour", () => {
    // Mon 15 Dec 07:00 to Wed 17 Dec 16:00, Brisbane time.
    expect(hireDays(new Date("2026-12-14T21:00:00Z"), new Date("2026-12-17T06:00:00Z"), new Date(), BNE)).toBe(2);
  });

  it("across local midnight counts the next day; the same instants differ by timezone", () => {
    const placed = new Date("2026-12-17T12:30:00Z"); // 22:30 Brisbane, 23:30 Sydney on the 17th
    const removed = new Date("2026-12-19T13:30:00Z"); // 23:30 Brisbane on the 19th, 00:30 Sydney on the 20th
    expect(hireDays(placed, removed, new Date(), BNE)).toBe(2);
    expect(hireDays(placed, removed, new Date(), SYD)).toBe(3);
  });

  it("a unit still on site counts to the as-at date", () => {
    const placed = new Date("2026-12-14T22:00:00Z"); // 08:00 Tue 15 Dec Brisbane
    const asAt = new Date("2026-12-18T02:00:00Z"); // 12:00 Fri 18 Dec Brisbane
    expect(hireDays(placed, null, asAt, BNE)).toBe(3);
  });

  it("unusable dates (removed before placed) count nothing", () => {
    expect(hireDays(new Date("2026-12-17T00:00:00Z"), new Date("2026-12-16T00:00:00Z"), new Date(), BNE)).toBe(0);
  });
});

describe("visitLabourHours", () => {
  const at = (iso: string) => new Date(iso);
  it("rounds up to the next quarter hour", () => {
    expect(visitLabourHours(at("2026-12-15T00:00:00Z"), at("2026-12-15T01:00:00Z"))).toBe(1);
    expect(visitLabourHours(at("2026-12-15T00:00:00Z"), at("2026-12-15T01:01:00Z"))).toBe(1.25);
    expect(visitLabourHours(at("2026-12-15T00:00:00Z"), at("2026-12-15T00:05:00Z"))).toBe(0.25);
  });

  it("refuses a visit with no times, a zero or negative length, or longer than a day", () => {
    expect(visitLabourHours(null, at("2026-12-15T01:00:00Z"))).toBeNull();
    expect(visitLabourHours(at("2026-12-15T01:00:00Z"), at("2026-12-15T01:00:00Z"))).toBeNull();
    expect(visitLabourHours(at("2026-12-15T01:00:00Z"), at("2026-12-15T00:00:00Z"))).toBeNull();
    expect(visitLabourHours(at("2026-12-15T00:00:00Z"), at("2026-12-16T00:01:00Z"))).toBeNull();
  });
});

describe("labourDayType", () => {
  it("follows the local day of arrival", () => {
    // 14:30Z Fri 18 Dec = 00:30 Sat 19 Dec Brisbane.
    expect(labourDayType(new Date("2026-12-18T14:30:00Z"), BNE)).toBe("saturday");
    expect(labourDayType(new Date("2026-12-18T12:30:00Z"), BNE)).toBe("weekday");
    // 13:30Z Sat 19 Dec = 00:30 Sun 20 Dec Sydney (UTC+11), 23:30 Sat Brisbane.
    expect(labourDayType(new Date("2026-12-19T13:30:00Z"), SYD)).toBe("sunday");
    expect(labourDayType(new Date("2026-12-19T13:30:00Z"), BNE)).toBe("saturday");
  });
});
