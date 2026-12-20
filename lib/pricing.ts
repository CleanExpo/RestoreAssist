import { CUSTOMER_WATER_STANDARD } from "./nir-standards-mapping";

/**
 * RA-7714 — the plan's monthly inspection-report allowance, stated ONCE.
 * $99 AUD a month buys the CRM with this many inspection reports. Every
 * surface that states or enforces the allowance reads it through
 * PRICING_CONFIG below (pricing page, subscription page, lib/report-limits.ts
 * enforcement), so the number cannot drift between them again (the
 * Subscription page once said reports were unlimited while this said 50 a
 * month).
 */
const PLAN_REPORT_ALLOWANCE = 50;

/**
 * Founder ruling R1 (Phill McGurk, 21/12/2026): the free trial gives 10
 * report credits. Until then the trial shared PLAN_REPORT_ALLOWANCE (50); the
 * ruling splits them. New sign-ups only: balances already granted to existing
 * trial users are not changed. Guarded by
 * lib/__tests__/trial-credits-founder-ruling.test.ts.
 */
const TRIAL_REPORT_CREDITS = 10;

export const PRICING_CONFIG = {
  /**
   * Public marketing free tier — SSOT for trial copy.
   *
   * This is a TIME-LIMITED free trial, not a "free forever" tier. The signup
   * page, the public pricing page, and the welcome email all source their
   * numbers from here so the marketing copy can never drift from what the
   * registration endpoint actually grants.
   *
   * Every signup path sources its grant from here so a trial is identical
   * regardless of how the user signs up:
   *   - app/api/auth/register/route.ts            (email + password)
   *   - app/api/auth/google-signin/route.ts       (Google OAuth, web)
   *   - app/api/auth/native-token-exchange/route.ts (Apple/Google, native iOS)
   *   - app/api/user/profile/route.ts             (profile auto-create fallback)
   * Each grants `creditsRemaining: trialReportCredits`,
   * `quickFillCreditsRemaining: trialQuickFillCredits`, and
   * `trialEndsAt = now + trialDays days`. Keep these values in lock-step with
   * those grants (asserted by lib/__tests__/pricing-integrity.test.ts).
   */
  free: {
    name: "Free Trial",
    displayName: "Free Trial",
    amount: 0,
    currency: "AUD",
    /** Length of the free trial in days. Mirrors `trialEndsAt` in register/route.ts. */
    trialDays: 15,
    /** Report credits granted on signup. Mirrors `creditsRemaining` in register/route.ts. */
    trialReportCredits: TRIAL_REPORT_CREDITS,
    /** Quick Fill credits granted on signup. Mirrors `quickFillCreditsRemaining`. */
    trialQuickFillCredits: 30,
    /** @deprecated Use `trialReportCredits`. Kept so display cards reading `reportLimit` still work. */
    reportLimit: TRIAL_REPORT_CREDITS,
    description: `Try RestoreAssist free for 15 days — ${TRIAL_REPORT_CREDITS} inspection report credits, Basic reports, and available add-ons and integrations while the trial runs. No credit card required.`,
    features: [
      "15-day free trial",
      `${TRIAL_REPORT_CREDITS} inspection report credits`,
      // NOT "AI-powered". The shipped Quick Fill copies hardcoded scenario
      // data; `generateQuickFillData` (lib/deepseek-api.ts:74) has zero callers
      // anywhere in the repository, so there is no AI in this path to sell.
      // This said "30 Quick Fill credits", which CONTRADICTED the tier
      // comparison rendered from this same config on the same page ("Unlimited
      // during the trial, then 30 credits"). The handler settles it:
      // app/api/user/quick-fill-credits/route.ts returns
      // `creditsRemaining: null, hasUnlimited: true` for isTrialWithinPeriod
      // and does not decrement. A trial user inside the window has unlimited
      // Quick Fill; the 30 credits are what remains once the window closes.
      //
      // Fixing the comparison and leaving the config bullet was the same
      // partial-sweep failure this surface keeps producing.
      // Deliberately does NOT use the word "unlimited", even though Quick Fill
      // genuinely is unmetered in-window. lib/__tests__/pricing-integrity.test.ts
      // asserts no free-tier bullet matches /forever|unlimited/i, because this
      // is a TIME-LIMITED trial and an unbounded-sounding claim on it is the
      // exact thing that guard exists to stop. It caught this line when it was
      // first written as "Unlimited Quick Fill during the trial".
      //
      // The copy was changed to fit the guard, not the guard to fit the copy.
      "Quick Fill runs without a credit limit during the trial, then 30 credits (form auto-fill)",
      "Basic report type",
      "Basic reports without pasting an API key",
      // No standard-conformity claim here. lib/iicrc-inclusion-check.ts states the
      // hard rule that this product never asserts "complies", "certifies",
      // "meets [the standard]" or "required by law", enforced by
      // lib/__tests__/iicrc-inclusion-check.test.ts, and full S500 clause
      // ingestion is blocked pending legal clearance. Alignment is the only
      // claim the build supports: the section INDEX ships
      // (lib/standards/s500-sections.ts), the licensed wording does not.
      // Wording matches app/features/page.tsx so the two surfaces agree.
      `Reports structured on ${CUSTOMER_WATER_STANDARD} sections`,
      "PDF & Excel export",
      "Email support",
    ],
  },

  // Stripe Price IDs — SERVER ONLY. The single $99 Monthly Plan
  // (RA-6929/6930/6931; C1/C3). Yearly was retired.
  //
  // NEVER send these ids from client components. `STRIPE_PRICE_*` is not
  // NEXT_PUBLIC, so browser bundles see the "MONTHLY_PLAN" placeholder and
  // checkout would 400 "Unknown or unsupported plan". Clients POST
  // `{ plan: "monthly" }`; `/api/create-checkout-session` resolves the real
  // price from env on the server.
  prices: {
    monthly: process.env.STRIPE_PRICE_MONTHLY || "MONTHLY_PLAN",
  },

  // Pricing Details (for display) — one catalog, one card. Every checkout
  // entry point (public pricing, dashboard pricing, the expired-trial
  // hard-paywall) sells from this single $99 Monthly Plan.
  pricing: {
    monthly: {
      name: "Monthly Plan",
      displayName: "Monthly",
      amount: 99.0,
      currency: "AUD",
      interval: "month",
      reportLimit: PLAN_REPORT_ALLOWANCE,
      popular: true,
      signupBonus: 10, // Additional 10 reports on first month signup
      features: [
        `${PLAN_REPORT_ALLOWANCE} inspection reports per month`,
        "First month signup bonus: +10 reports",
        "PDF & Excel export",
        "Email support",
        // NOT "All integrations". Three of the seven recurring add-ons in
        // lib/billing/addon-registry.ts ARE integrations — Online Bookkeeping
        // Connection, Service CRM Connection and Payments Collection — each a
        // separate monthly subscription on top of this plan. Promising "all
        // integrations" here promised things that cost extra. Their real
        // prices are rendered on the pricing page by CostDisclosure, read
        // straight from the registry.
        "Integrations available as separately-priced add-ons",
        // See the note on the free tier's equivalent bullet.
        `Reports structured on ${CUSTOMER_WATER_STANDARD} sections`,
        // "Priority processing" was REMOVED because it does not exist. It is
        // not gated-but-unenforced like the report-type bullets — there is no
        // implementation of any kind. Searched app/, lib/ and components/ for
        // "priority": the only hits are the sitemap's SEO weights in
        // app/sitemap.ts. No queue, no priority column, no ordering logic, and
        // the generation-route rate limits are identical for trial and paid.
        // A positive control on the same search (quickFillCredits, 19 hits)
        // confirms the search itself works.
        //
        // This is the worst class of claim on a pricing page: not a capability
        // the buyer can obtain another way, but one that was never built and is
        // being charged for. Build it before selling it.
      ],
    },
  },

  // Add-ons for additional reports
  addons: {
    pack8: {
      name: "8 Additional Reports",
      displayName: "8 Reports Pack",
      amount: 20.0,
      currency: "AUD",
      reportLimit: 8,
      description: "Add 8 additional reports to your monthly limit",
    },
    pack25: {
      name: "25 Additional Reports",
      displayName: "25 Reports Pack",
      amount: 50.0,
      currency: "AUD",
      reportLimit: 25,
      description: "Add 25 additional reports to your monthly limit",
      popular: true,
    },
    pack60: {
      name: "60 Additional Reports",
      displayName: "60 Reports Pack",
      amount: 100.0,
      currency: "AUD",
      reportLimit: 60,
      description: "Add 60 additional reports to your monthly limit",
      badge: "Best Value",
    },
  },
} as const;

export type PricingPlan = keyof typeof PRICING_CONFIG.pricing;
export type PricingDetails = (typeof PRICING_CONFIG.pricing)[PricingPlan];
export type AddonPack = keyof typeof PRICING_CONFIG.addons;
export type AddonDetails = (typeof PRICING_CONFIG.addons)[AddonPack];

/** Stored `User.subscriptionPlan` value for the single $99 Monthly Plan. */
export const MONTHLY_PLAN_NAME = PRICING_CONFIG.pricing.monthly.name;

/**
 * Resolve what the Subscription page should show for a DB-only (no Stripe
 * subscriptionId) ACTIVE grant — e.g. `npm run script:upgrade-user`.
 *
 * Amount is returned in **cents** to match Stripe `unit_amount` and the
 * page's `formatPrice(amount, currency)` helper.
 */
export function resolveLocalSubscriptionPlanDisplay(
  subscriptionPlan: string | null | undefined,
): {
  name: string;
  amountCents: number;
  currency: string;
  interval: string;
} {
  const monthly = PRICING_CONFIG.pricing.monthly;
  const plan = (subscriptionPlan ?? "").trim();

  // Ops / Stripe fulfillment both stamp "Monthly Plan".
  if (
    !plan ||
    plan === monthly.name ||
    plan === monthly.displayName ||
    /^monthly/i.test(plan)
  ) {
    return {
      name: monthly.name,
      amountCents: Math.round(monthly.amount * 100),
      currency: monthly.currency.toLowerCase(),
      interval: monthly.interval,
    };
  }

  if (/^lifetime$/i.test(plan)) {
    return {
      name: "Lifetime",
      amountCents: 0,
      currency: monthly.currency.toLowerCase(),
      interval: "month",
    };
  }

  // Unknown / grandfathered labels — keep the stored name, never invent $0
  // for the current catalog Monthly Plan (handled above).
  return {
    name: plan,
    amountCents: 0,
    currency: monthly.currency.toLowerCase(),
    interval: "month",
  };
}
