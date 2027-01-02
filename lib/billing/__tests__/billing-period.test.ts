import type Stripe from "stripe";
import { describe, expect, it, vi } from "vitest";
import { PRICING_CONFIG } from "@/lib/pricing";
import { AccountChanged, billingPeriod, periodOf, untilAccountHolds } from "../billing-period";
import { isAddonSubscription, isLiveBaseSubscription, unreadProducts } from "../live-base-subscription";
import { firstOfNextMonth } from "../monthly-reset";
import { amountFromStripe, amountInWords } from "../stripe-amount";

const START = 1_900_000_000;
const END = START + 30 * 86_400;
const date = (seconds: number) => new Date(seconds * 1000);
const plan = (period: object = { current_period_start: START, current_period_end: END }) => ({
  price: { id: PRICING_CONFIG.prices.monthly, recurring: { interval: "month" } },
  ...period,
});
const seat = {
  price: { id: "price_seat", product: { metadata: { sku: "TECHNICIAN_SEATS" } } },
  current_period_start: START - 9,
  current_period_end: END - 9,
};
const sub = (items: unknown[], extra: object = {}) =>
  ({ id: "sub_1", status: "active", items: { data: items }, ...extra }) as unknown as Stripe.Subscription;

describe("the dates a plan is billed for", () => {
  it("are the plan's, not those of an add-on listed before it", () => {
    expect(periodOf(sub([seat, plan()]))).toEqual({ start: date(START), end: date(END) });
  });

  it.each([
    ["a fraction", END + 0.5],
    ["milliseconds", END * 1000],
    ["nothing", 0],
    ["text", String(END)],
    ["not a number", Number.NaN],
  ])("are not taken from %s", (_what, end) => {
    expect(periodOf(sub([plan({ current_period_start: START, current_period_end: end })])).end).toBeUndefined();
  });

  it.each([
    ["ends before it starts", START - 1],
    ["ends as it starts", START],
  ])("are none when the period %s", (_what, end) => {
    expect(periodOf(sub([plan({ current_period_start: START, current_period_end: end })]))).toEqual({});
  });

  it("are none when only the start is given", () => {
    expect(periodOf(sub([plan({ current_period_start: START })]))).toEqual({});
  });

  it.each([
    ["canceled", date(END - 9)],
    ["incomplete_expired", date(END - 9)],
  ])("end the day a plan that is %s did", (status, ended) => {
    expect(billingPeriod(sub([plan()], { status, ended_at: END - 9 }), "sub_1")).toEqual({
      subscriptionEndsAt: ended,
      nextBillingDate: null,
      lastBillingDate: date(START),
    });
  });

  it("stay as stored when the same subscription leaves them out, and are cleared for another", () => {
    const without = sub([plan({})]);
    expect(billingPeriod(without, "sub_1")).toEqual({
      subscriptionEndsAt: undefined,
      nextBillingDate: undefined,
      lastBillingDate: undefined,
    });
    expect(billingPeriod(without, "sub_before")).toEqual({
      subscriptionEndsAt: null,
      nextBillingDate: null,
      lastBillingDate: null,
    });
  });
});

describe("what counts as the plan", () => {
  it.each([
    ["its type", sub([plan()], { metadata: { type: "technician_seats_addon" } })],
    ["only its SKU", sub([plan()], { metadata: { sku: "TECHNICIAN_SEATS" } })],
    ["only its product", sub([seat])],
  ])("an add-on known by %s does not", (_what, addon) => {
    expect(isAddonSubscription(addon)).toBe(true);
    expect(isLiveBaseSubscription(addon)).toBe(false);
  });

  it.each([
    ["an empty line", sub([{}])],
    ["a price without an id", sub([{ price: {} }])],
  ])("%s does not", (_what, unreadable) => {
    expect(isLiveBaseSubscription(unreadable)).toBe(false);
  });

  it("the products to read are those Stripe gives only by id, when nothing else says what it is", () => {
    const byId = (id: string) => ({ price: { id: "price_any", product: id } });
    expect(unreadProducts(sub([byId("prod_1")]))).toEqual(["prod_1"]);
    expect(unreadProducts(sub([byId("prod_1"), plan()]))).toEqual([]);
    expect(unreadProducts(sub([byId("prod_1")], { metadata: { sku: "TECHNICIAN_SEATS" } }))).toEqual([]);
  });

  it("a plan with an add-on beside it does", () => {
    expect(isAddonSubscription(sub([seat, plan()]))).toBe(false);
    expect(isLiveBaseSubscription(sub([seat, plan()]))).toBe(true);
  });
});

describe("untilAccountHolds", () => {
  it("does the whole of it again when the account changed, and stops at four", async () => {
    const twice = vi.fn().mockRejectedValueOnce(new AccountChanged("u1")).mockResolvedValue("done");
    expect(await untilAccountHolds(twice)).toBe("done");
    expect(twice).toHaveBeenCalledTimes(2);

    const never = vi.fn().mockRejectedValue(new AccountChanged("u1"));
    await expect(untilAccountHolds(never)).rejects.toBeInstanceOf(AccountChanged);
    expect(never).toHaveBeenCalledTimes(4);
  });

  it("passes on any other fault at once", async () => {
    const down = vi.fn().mockRejectedValue(new Error("stripe is down"));
    await expect(untilAccountHolds(down)).rejects.toThrow("stripe is down");
    expect(down).toHaveBeenCalledTimes(1);
  });
});

it.each([
  [new Date(2027, 0, 31, 10), new Date(2027, 1, 1)],
  [new Date(2027, 11, 31), new Date(2028, 0, 1)],
  [new Date(2027, 1, 1), new Date(2027, 2, 1)],
])("the month's reports start again on the first of the next month: %s", (now, first) => {
  expect(firstOfNextMonth(now)).toEqual(first);
});

it.each([
  ["aud", 99, "99.00"],
  ["jpy", 9900, "9900"],
  ["kwd", 9.9, "9.900"],
  ["ugx", 99, "99.00"],
])("9900 of Stripe's units of %s", (currency, amount, words) => {
  expect(amountFromStripe(9900, currency)).toBe(amount);
  expect(amountInWords(9900, currency)).toBe(words);
});

it.each([
  [Number.NaN, "aud"],
  [-1, "aud"],
  [99.5, "aud"],
  [9900, ""],
  [9900, "dollars"],
])("%s of %j is no amount", (units, currency) => {
  expect(amountFromStripe(units, currency)).toBeNull();
  expect(amountInWords(units, currency)).toBeNull();
});
