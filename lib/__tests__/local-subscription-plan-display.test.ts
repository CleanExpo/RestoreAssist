import { describe, expect, it } from "vitest";
import {
  MONTHLY_PLAN_NAME,
  PRICING_CONFIG,
  resolveLocalSubscriptionPlanDisplay,
} from "@/lib/pricing";

describe("resolveLocalSubscriptionPlanDisplay", () => {
  it("maps Monthly Plan to $99 AUD cents for the Subscription page", () => {
    const display = resolveLocalSubscriptionPlanDisplay(MONTHLY_PLAN_NAME);
    expect(display).toEqual({
      name: "Monthly Plan",
      amountCents: 9900,
      currency: "aud",
      interval: "month",
    });
    expect(display.amountCents / 100).toBe(
      PRICING_CONFIG.pricing.monthly.amount,
    );
  });

  it.each([null, "", "Monthly Plan - Founders"])("guesses no price for a plan recorded as %j", (plan) => {
    expect(resolveLocalSubscriptionPlanDisplay(plan)).toMatchObject({
      name: plan || "Subscription",
      amountCents: null,
    });
  });

  it("keeps Lifetime as a zero-amount display label", () => {
    expect(resolveLocalSubscriptionPlanDisplay("Lifetime")).toMatchObject({
      name: "Lifetime",
      amountCents: 0,
    });
  });

  it("gives no price for a plan that isn't in the catalog, rather than nothing to pay", () => {
    expect(resolveLocalSubscriptionPlanDisplay("Yearly Plan")).toMatchObject({
      name: "Yearly Plan",
      amountCents: null,
      interval: "year",
    });
    expect(resolveLocalSubscriptionPlanDisplay("Founders Plan")).toMatchObject({
      name: "Founders Plan",
      amountCents: null,
      interval: "month",
    });
  });
});
