import { afterEach, expect, it } from "vitest";
import { isOverdueByDate } from "@/lib/invoice-status";
import { toLocalDateInputValue } from "../calc";
import { writtenDay } from "../written-day";

const zone = process.env.TZ;
afterEach(() => {
  process.env.TZ = zone;
});

it.each(["America/Los_Angeles", "UTC", "Australia/Brisbane"])("shows the day that was written, in %s", (tz) => {
  process.env.TZ = tz;
  expect(toLocalDateInputValue(writtenDay("2026-12-10T00:00:00.000Z"))).toBe("2026-12-10");
  expect(writtenDay(null)).toBeNull();
});

it("leaves one kept with a time as the moment it was", () => {
  process.env.TZ = "Australia/Brisbane";
  expect(toLocalDateInputValue(writtenDay("2026-12-09T23:00:00.000Z"))).toBe("2026-12-10");
});

it("is not overdue on the day it is due", () => {
  process.env.TZ = "America/Los_Angeles";
  const today = toLocalDateInputValue();
  expect(isOverdueByDate("SENT", `${today}T00:00:00.000Z`, 100)).toBe(false);
});

it("is overdue by the business's own day, not this computer's", () => {
  process.env.TZ = "UTC";
  expect(isOverdueByDate("SENT", "2027-01-31T00:00:00.000Z", 100, "2027-01-31")).toBe(false);
  expect(isOverdueByDate("SENT", "2027-01-31T00:00:00.000Z", 100, "2027-02-01")).toBe(true);
});
