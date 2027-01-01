import { describe, expect, it } from "vitest";
import { betweenDays } from "@/lib/invoices/written-day";
import { dayIn, isDay, monthAt, startOfDayIn } from "../zoned-day";

describe("the moment a day begins", () => {
  it.each([
    ["Australia/Brisbane", "2027-01-31", "2027-01-30T14:00:00.000Z"],
    // Summer time starts on this day in Sydney, and ends on the next.
    ["Australia/Sydney", "2027-10-03", "2027-10-02T14:00:00.000Z"],
    ["Australia/Sydney", "2027-10-04", "2027-10-03T13:00:00.000Z"],
    ["Australia/Sydney", "2027-04-04", "2027-04-03T13:00:00.000Z"],
    ["Australia/Sydney", "2027-04-05", "2027-04-04T14:00:00.000Z"],
    ["Australia/Lord_Howe", "2027-10-03", "2027-10-02T13:30:00.000Z"],
    ["Pacific/Auckland", "2027-09-26", "2027-09-25T12:00:00.000Z"],
    ["Pacific/Chatham", "2027-09-26", "2027-09-25T11:15:00.000Z"],
  ])("in %s on %s is %s", (timeZone, day, at) => {
    expect(startOfDayIn(day, timeZone).toISOString()).toBe(at);
  });

  it.each(["Australia/Sydney", "Australia/Adelaide", "Australia/Lord_Howe", "Pacific/Auckland", "Pacific/Chatham"])(
    "is the first of its day, all through a year in %s",
    (timeZone) => {
      for (let at = Date.UTC(2027, 0, 1); at < Date.UTC(2028, 0, 1); at += 86_400_000) {
        const day = new Date(at).toISOString().slice(0, 10);
        const start = startOfDayIn(day, timeZone);
        expect(dayIn(start, timeZone), day).toBe(day);
        expect(dayIn(new Date(start.getTime() - 1), timeZone), day).not.toBe(day);
      }
    },
  );

  it("starts a month that begins as the clocks change", () => {
    expect(monthAt(new Date("2028-10-15T00:00:00Z"), "Australia/Sydney")).toEqual({
      gte: new Date("2028-09-30T14:00:00Z"),
      lt: new Date("2028-10-31T13:00:00Z"),
    });
  });
});

it("knows a day on the calendar from one that isn't", () => {
  expect(isDay("2028-02-29")).toBe(true);
  for (const text of ["2027-02-29", "2027-02-30", "2027-04-31", "2027-13-01", "0", "", "2027-1-1"]) {
    expect(isDay(text), text).toBe(false);
  }
});

describe("from one day to another", () => {
  const within = (from: string | null, to: string | null) => betweenDays(from, to, "Australia/Brisbane");

  it("takes both days, whole", () => {
    expect(within("2027-02-01", "2027-02-28")).toEqual({
      gte: new Date("2027-01-31T14:00:00Z"),
      lt: new Date("2027-02-28T14:00:00Z"),
    });
    expect(within(null, null)).toEqual({});
    expect(within("2027-01-31T09:30:00Z", "2027-01-31T09:30:00+10:00")).toBeNull();
    expect(within("2027-01-31T09:30:00+10:00", "2027-01-31T09:30:00Z")).toEqual({
      gte: new Date("2027-01-30T23:30:00Z"),
      lte: new Date("2027-01-31T09:30:00Z"),
    });
  });

  it.each([
    ["2027-02-30", null],
    [null, "2027-04-31"],
    ["0", null],
    [null, "0"],
    ["2027-02-30T00:00:00Z", null],
    ["2027-02-02", "2027-02-01"],
    ["soon", null],
  ])("refuses %s to %s", (from, to) => {
    expect(within(from, to)).toBeNull();
  });
});
