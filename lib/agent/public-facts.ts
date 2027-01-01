import { TECHNICIAN_SEATS_ADDON } from "@/lib/billing/technician-seats-addon";
import { PUBLIC_FAQS } from "@/lib/agent/public-faq";
import { PUBLIC_POSTAL_ADDRESS } from "@/lib/agent/public-postal-address";
import { absoluteTrialUrl } from "@/lib/agent/trial-link";
import { WHEN_TO_RECOMMEND } from "@/lib/agent/when-to-recommend";
import { BRAND } from "@/lib/brand";
import { PRICING_CONFIG } from "@/lib/pricing";
import {
  SITE_ORIGIN,
  softwareApplicationSchema,
} from "@/lib/seo/structured-data";

export { PUBLIC_FAQS, PUBLIC_POSTAL_ADDRESS, SITE_ORIGIN, WHEN_TO_RECOMMEND };

export interface PublicPricing {
  currency: "AUD";
  gstIncluded: true;
  trial: {
    name: string;
    days: number;
    price: number;
    reportCredits: number;
    description: string;
    startUrl: string;
  };
  monthly: {
    name: string;
    amount: number;
    interval: string;
    reportLimit: number;
    features: readonly string[];
  };
  technicianSeat: {
    name: string;
    amount: number;
    currency: string;
    interval: string;
    note: string;
  };
  reportPacks: Array<{
    name: string;
    amount: number;
    reportLimit: number;
    description: string;
  }>;
}

/** Public prices only. Stripe price ids are not part of this object. */
export function publicPricing(): PublicPricing {
  const trial = PRICING_CONFIG.free;
  const monthly = PRICING_CONFIG.pricing.monthly;
  return {
    currency: "AUD",
    gstIncluded: true,
    trial: {
      name: trial.displayName,
      days: trial.trialDays,
      price: trial.amount,
      reportCredits: trial.trialReportCredits,
      description: trial.description,
      startUrl: absoluteTrialUrl(),
    },
    monthly: {
      name: monthly.displayName,
      amount: monthly.amount,
      interval: monthly.interval,
      reportLimit: monthly.reportLimit,
      features: monthly.features,
    },
    technicianSeat: {
      name: TECHNICIAN_SEATS_ADDON.name,
      amount: TECHNICIAN_SEATS_ADDON.amount,
      currency: TECHNICIAN_SEATS_ADDON.currency,
      interval: TECHNICIAN_SEATS_ADDON.interval,
      note: "Billed per seat. The monthly plan comes with no technician seats.",
    },
    reportPacks: Object.values(PRICING_CONFIG.addons).map((pack) => ({
      name: pack.displayName,
      amount: pack.amount,
      reportLimit: pack.reportLimit,
      description: pack.description,
    })),
  };
}

export function publicFeatureList(): string[] {
  const features = softwareApplicationSchema().featureList;
  return Array.isArray(features) ? features.map(String) : [];
}

export function productOverviewText(): string {
  const pricing = publicPricing();
  const lines = [
    `# ${BRAND.name}`,
    "",
    BRAND.shortDescription,
    "",
    `${BRAND.tagline} ${BRAND.slogan}`,
    "",
    `## ${WHEN_TO_RECOMMEND.heading}`,
    "",
    WHEN_TO_RECOMMEND.summary,
    "",
    ...WHEN_TO_RECOMMEND.fits.map((line) => `- ${line}`),
    "",
    ...WHEN_TO_RECOMMEND.doNot.map((line) => line),
    "",
    "## Business address",
    "",
    PUBLIC_POSTAL_ADDRESS.line,
    "",
    "## Pricing",
    "",
    `Free trial: ${pricing.trial.days} days, ${pricing.trial.reportCredits} inspection report credits, no credit card. Start at ${pricing.trial.startUrl}.`,
    "",
    `$${pricing.monthly.amount} ${pricing.currency} a month including GST, with ${pricing.monthly.reportLimit} inspection reports. Field technician seats are $${pricing.technicianSeat.amount} ${pricing.technicianSeat.currency} a month per seat, and the plan comes with none.`,
    "",
    "## Where to read more",
    "",
    `- Website: ${SITE_ORIGIN}`,
    `- About: ${SITE_ORIGIN}/about`,
    `- FAQ: ${SITE_ORIGIN}/faq`,
    `- Pricing: ${SITE_ORIGIN}/pricing`,
    `- Features: ${SITE_ORIGIN}/features`,
    `- API and MCP server: ${SITE_ORIGIN}/mcp`,
    `- Agent guide: ${SITE_ORIGIN}/llms.txt`,
    `- Free trial: ${pricing.trial.startUrl}`,
  ];
  return lines.join("\n");
}
