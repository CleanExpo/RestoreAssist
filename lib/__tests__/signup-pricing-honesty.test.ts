/**
 * RA-7549 — signup / pricing honesty.
 *
 * A stranger must see that Basic works without pasting an API key, and
 * when provider charges apply. The post-signup CTA must name that path
 * and land on `/dashboard/reports/new`.
 */

import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  BASIC_REPORT_CTA_LABEL,
  BASIC_REPORT_PATH,
  BASIC_WITHOUT_KEY_BODY,
  BASIC_WITHOUT_KEY_HEADLINE,
  PAID_AI_KEY_REQUIRED_BODY,
  PUBLIC_FREE_CTA_LABEL,
  PUBLIC_TRIAL_PATH,
  SETUP_AI_KEY_OPTIONAL_HINT,
  SETUP_AI_KEY_OPTIONAL_TITLE,
  SETUP_AI_KEY_REQUIRED_TITLE,
  OPTIMISED_AI_KEY_REQUIRED_BODY,
  REPORT_AI_KEY_REQUIRED_BODY,
  TRIAL_AI_KEY_BODY,
  TRIAL_AI_KEY_TITLE,
  reportGenByokRequiredBody,
  SELLABLE_CHECKOUT_PLANS,
  afterTrialPlanNote,
  assertPublicPricingCta,
  pinPublicPricingCta,
  publicPackAfterSubscribeNote,
  publicPaidPlanCtaLabel,
  signupNoJsFallbackText,
} from "@/lib/signup-pricing-honesty";
import { catalogMonthlyCurrency } from "@/lib/billing/checkout-presentation";
import { PRICING_CONFIG } from "@/lib/pricing";

const repoRoot = join(__dirname, "..", "..");
const readSrc = (rel: string) => readFileSync(join(repoRoot, rel), "utf8");

const DISHONEST = [
  /API key is required to operate/i,
  /You will need an Anthropic or OpenAI API key to generate/i,
  /Without a key configured, report generation will be unavailable/i,
  /Report generation on every plan[^.]*runs on your own/i,
  /Bring your own AI key/i,
];

describe("RA-7549 signup/pricing honesty SSOT", () => {
  it("names the Basic-without-key claim and the working report path", () => {
    expect(BASIC_WITHOUT_KEY_HEADLINE).toMatch(/without an API key/i);
    expect(BASIC_WITHOUT_KEY_BODY).toMatch(/without pasting/i);
    expect(BASIC_WITHOUT_KEY_BODY).toMatch(/Provider charges apply only when/i);
    expect(BASIC_REPORT_CTA_LABEL).toBe("Create Basic report without API key");
    expect(BASIC_REPORT_PATH).toBe("/dashboard/reports/new");
    expect(SETUP_AI_KEY_OPTIONAL_TITLE).toMatch(/optional/i);
    expect(SETUP_AI_KEY_OPTIONAL_TITLE).not.toMatch(/add your/i);
    expect(SETUP_AI_KEY_REQUIRED_TITLE).toMatch(/add your/i);
    expect(SETUP_AI_KEY_OPTIONAL_HINT).toMatch(/AI reports need your own AI key/i);
    expect(SETUP_AI_KEY_OPTIONAL_HINT).not.toMatch(/required to operate/i);
    expect(PAID_AI_KEY_REQUIRED_BODY).toMatch(/uses your own Anthropic or OpenAI key/i);
    expect(PAID_AI_KEY_REQUIRED_BODY).not.toMatch(/required to operate/i);
    // RA-8908: every no-key message names the key and where to add it, says
    // Basic needs none, and never offers a platform or trial-credit key.
    expect(TRIAL_AI_KEY_TITLE).toMatch(/add your own AI key/i);
    for (const body of [
      TRIAL_AI_KEY_BODY,
      SETUP_AI_KEY_OPTIONAL_HINT,
      REPORT_AI_KEY_REQUIRED_BODY,
      OPTIMISED_AI_KEY_REQUIRED_BODY,
    ]) {
      expect(body).toMatch(/Anthropic/);
      expect(body).toContain("Settings → AI Providers");
      expect(body).toMatch(/Basic reports use no AI and need no key/);
      expect(body).not.toMatch(/platform|trial credit|optional upgrade/i);
    }
    expect(reportGenByokRequiredBody("ANTHROPIC")).toMatch(/add your own key/i);
    expect(reportGenByokRequiredBody("ANTHROPIC")).toMatch(/ANTHROPIC/);
  });

  it("signup and pricing pages source the claim from the SSOT", () => {
    const signup = readSrc("app/signup/SignupForm.tsx");
    expect(signup).toContain("SIGNUP_KEY_NOTE_TITLE");
    expect(signup).toContain("SIGNUP_KEY_NOTE_BODY");
    expect(signup).toContain("@/lib/signup-pricing-honesty");

    const pricing = readSrc("app/pricing/page.tsx");
    expect(pricing).toContain("PRICING_KEY_ALERT_TITLE");
    expect(pricing).toContain("PRICING_KEY_ALERT_BODY");
    expect(pricing).toContain("@/lib/signup-pricing-honesty");

    const aiKeyCard = readSrc("components/setup/AiKeyCard.tsx");
    expect(aiKeyCard).toContain("SETUP_AI_KEY_OPTIONAL_HINT");
    expect(aiKeyCard).toContain("SETUP_AI_KEY_OPTIONAL_TITLE");
    expect(aiKeyCard).toContain("@/lib/signup-pricing-honesty");

    const setupShell = readSrc("components/setup/SetupShell.tsx");
    expect(setupShell).toContain("SETUP_AI_KEY_OPTIONAL_TITLE");
    expect(setupShell).toContain("SETUP_AI_KEY_REQUIRED_TITLE");

    const onboardingStep = readSrc("lib/onboarding/ai-provider-step.ts");
    expect(onboardingStep).toContain("PAID_AI_KEY_REQUIRED_BODY");
    expect(onboardingStep).toContain("TRIAL_AI_KEY_TITLE");
    expect(onboardingStep).toContain("TRIAL_AI_KEY_BODY");

    const resolver = readSrc("lib/ai/resolve-workspace-ai-key.ts");
    expect(resolver).toContain("reportGenByokRequiredBody");

    for (const route of [
      "app/api/reports/route.ts",
      "app/api/reports/generate-enhanced/route.ts",
      "app/api/reports/[id]/client-summary/route.ts",
    ]) {
      expect(readSrc(route), route).toContain("REPORT_AI_KEY_REQUIRED_BODY");
    }
    const inspectionRoute = readSrc(
      "app/api/reports/generate-inspection-report/route.ts",
    );
    expect(inspectionRoute).toContain("OPTIMISED_AI_KEY_REQUIRED_BODY");
    expect(inspectionRoute).not.toMatch(
      /Add an Anthropic or OpenAI key in Settings/,
    );
  });

  it("signup, pricing, and post-signup surfaces drop the BYOK-required lie", () => {
    for (const rel of [
      "app/signup/page.tsx",
      "app/signup/SignupForm.tsx",
      "app/pricing/page.tsx",
      "components/pricing/CostDisclosure.tsx",
      "lib/email.ts",
      "app/dashboard/onboarding/OnboardingClient.tsx",
      "app/dashboard/DashboardHome.tsx",
      "components/setup/AiKeyCard.tsx",
      "components/setup/WelcomeOverview.tsx",
      "lib/onboarding/ai-provider-step.ts",
      "lib/setup/wizard-steps.ts",
    ]) {
      const src = readSrc(rel);
      for (const pattern of DISHONEST) {
        expect(src, `${rel} must not match ${pattern}`).not.toMatch(pattern);
      }
    }
  });

  it("post-signup CTA component links the labelled action to the Basic path", () => {
    const src = readSrc("components/onboarding/BasicReportWithoutKeyCta.tsx");
    expect(src).toContain("BASIC_REPORT_CTA_LABEL");
    expect(src).toContain("BASIC_REPORT_PATH");
    expect(src).toContain("href={BASIC_REPORT_PATH}");
  });
});

describe("RA-7549 Stripe-path CTA honesty (RA-7541 class)", () => {
  it("Checkout sells only the AUD monthly plan", () => {
    expect(SELLABLE_CHECKOUT_PLANS).toEqual(["monthly"]);
    expect(catalogMonthlyCurrency()).toBe("aud");
    expect(publicPaidPlanCtaLabel()).toMatch(/\$99 AUD\/month/);
    expect(afterTrialPlanNote()).toMatch(/\$99 AUD/);
    expect(signupNoJsFallbackText()).toContain(
      `${PRICING_CONFIG.free.trialDays} days`,
    );
    expect(signupNoJsFallbackText()).toContain(PRICING_CONFIG.free.trialReportCredits + " report credits");
    expect(signupNoJsFallbackText()).toContain("JavaScript is required to start");
    expect(signupNoJsFallbackText()).toContain("No credit card required");
    expect(signupNoJsFallbackText()).toContain(
      `$${PRICING_CONFIG.pricing.monthly.amount} AUD`,
    );
    const signup = readSrc("app/signup/SignupForm.tsx");
    expect(signup).toContain("signupNoJsFallbackText()");
    expect(signup).toContain("Continue with Google");
    expect(signup.indexOf("Continue with Google")).toBeLessThan(
      signup.indexOf('id="email"'),
    );
    expect(signup).toContain("or use email");
    expect(signup).not.toContain("confirmPassword");
    expect(signup).toContain("TERMS_MUST_BE_TICKED");
    expect(signup).not.toContain("disabled={isLoading || !acceptedTerms}");
    expect(publicPackAfterSubscribeNote()).toMatch(/\$99 AUD monthly plan/);
  });

  it("accepts the live trial and monthly CTAs", () => {
    expect(
      assertPublicPricingCta({
        kind: "trial",
        href: PUBLIC_TRIAL_PATH,
        label: PUBLIC_FREE_CTA_LABEL,
      }),
    ).toEqual({ ok: true });
    expect(
      assertPublicPricingCta({
        kind: "monthly",
        href: PUBLIC_TRIAL_PATH,
        label: publicPaidPlanCtaLabel(),
      }),
    ).toEqual({ ok: true });
    expect(
      assertPublicPricingCta({
        kind: "pack",
        href: null,
        label: publicPackAfterSubscribeNote(),
      }),
    ).toEqual({ ok: true });
  });

  it("rejects USD presentment, yearly, and pack-to-signup purchase CTAs", () => {
    const usd = assertPublicPricingCta({
      kind: "monthly",
      href: PUBLIC_TRIAL_PATH,
      label: "Subscribe — $73.85 USD",
    });
    expect(usd.ok).toBe(false);
    if (usd.ok) throw new Error("expected rejection");
    expect(usd.reason).toMatch(/USD/i);

    const yearly = assertPublicPricingCta({
      kind: "yearly",
      href: PUBLIC_TRIAL_PATH,
      label: "Start yearly plan",
    });
    expect(yearly.ok).toBe(false);

    const packLinked = assertPublicPricingCta({
      kind: "pack",
      href: "/signup",
      label: "Add to Plan",
    });
    expect(packLinked.ok).toBe(false);
    if (packLinked.ok) throw new Error("expected rejection");
    expect(packLinked.reason).toMatch(/monthly/i);

    const packSoft = assertPublicPricingCta({
      kind: "pack",
      href: null,
      label: "Add to Plan",
    });
    expect(packSoft.ok).toBe(false);
    if (packSoft.ok) throw new Error("expected rejection");
    expect(packSoft.reason).toMatch(/purchase CTA/i);

    expect(() =>
      pinPublicPricingCta({
        kind: "pack",
        href: null,
        label: "Add to Plan",
      }),
    ).toThrow(/RA-7549 public pricing CTA fail-closed/);
  });

  it("pricing page renders only through the runtime PublicPricingCta pin", () => {
    const src = readSrc("app/pricing/page.tsx");
    expect(src).toContain("PublicPricingCta");
    expect(src).toContain('kind={plan.isFree ? "trial" : "monthly"}');
    expect(src).toContain('kind="pack"');
    expect(src).not.toMatch(/Add to Plan/);
    expect(src).not.toMatch(/\bUSD\b/);
    expect(src).not.toMatch(/href=\{PUBLIC_TRIAL_PATH\}/);
  });

  it("signup names the AUD monthly plan that Stripe will sell after trial", () => {
    const src = readSrc("app/signup/SignupForm.tsx");
    expect(src).toContain("afterTrialPlanNote");
    expect(src).not.toMatch(/\bUSD\b/);
  });

  it("in-app pricing FAQ states the trial grant from PRICING_CONFIG", () => {
    // Every trial-reminder email lands on /dashboard/pricing. Its FAQ said
    // "30 free reports" while the trial grants 50 credits over 15 days.
    const src = readSrc("app/dashboard/pricing/page.tsx");
    expect(src).toContain("{PRICING_CONFIG.free.trialDays}-day trial");
    expect(src).toContain("{PRICING_CONFIG.free.trialReportCredits} report");
    expect(src).not.toMatch(/\b\d+ free reports\b/);
    // Expired trials get 402 from /api/reports/[id]/download.
    expect(src).toContain("downloading their PDFs requires an active");
  });
});
