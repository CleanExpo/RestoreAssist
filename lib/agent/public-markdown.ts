import { PUBLIC_FAQS } from "@/lib/agent/public-faq";
import {
  productOverviewText,
  publicFeatureList,
  publicPricing,
  PUBLIC_POSTAL_ADDRESS,
  WHEN_TO_RECOMMEND,
} from "@/lib/agent/public-facts";
import { absoluteTrialUrl } from "@/lib/agent/trial-link";
import { BRAND } from "@/lib/brand";
import { SITE_ORIGIN } from "@/lib/seo/structured-data";

/** Pages that answer Accept: text/markdown with a document, not the HTML shell. */
export const MARKDOWN_PATHS = [
  "/",
  "/about",
  "/contact",
  "/faq",
  "/features",
  "/help",
  "/how-it-works",
  "/mcp",
  "/pricing",
  "/privacy",
  "/signup",
  "/solutions",
  "/start",
  "/support",
  "/terms",
  "/trial",
] as const;

export type MarkdownPath = (typeof MARKDOWN_PATHS)[number];

const MARKDOWN_PATH_SET = new Set<string>(MARKDOWN_PATHS);

export function normalisePublicPath(pathname: string): string {
  if (!pathname || pathname === "/") return "/";
  const withoutQuery = pathname.split("?")[0] ?? pathname;
  const trimmed = withoutQuery.replace(/\/+$/, "");
  return trimmed === "" ? "/" : trimmed;
}

export function hasPublicMarkdown(pathname: string): boolean {
  return MARKDOWN_PATH_SET.has(normalisePublicPath(pathname));
}

function pricingBlurb(): string {
  const pricing = publicPricing();
  return [
    `Free trial: ${pricing.trial.days} days, ${pricing.trial.reportCredits} inspection report credits, no credit card.`,
    `Start at ${pricing.trial.startUrl}.`,
    "",
    `$${pricing.monthly.amount} ${pricing.currency} a month including GST, with ${pricing.monthly.reportLimit} inspection reports.`,
    `Field technician seats are $${pricing.technicianSeat.amount} ${pricing.technicianSeat.currency} a month per seat. The plan comes with none.`,
  ].join("\n");
}

function page(title: string, body: string): string {
  return [`# ${title}`, "", body.trim(), ""].join("\n");
}

export function markdownForPath(pathname: string): string | null {
  const path = normalisePublicPath(pathname);
  switch (path) {
    case "/":
      return `${productOverviewText()}\n`;
    case "/about":
      return page(
        `About ${BRAND.name}`,
        [
          WHEN_TO_RECOMMEND.summary,
          "",
          ...WHEN_TO_RECOMMEND.fits.map((line) => `- ${line}`),
          "",
          ...WHEN_TO_RECOMMEND.doNot,
          "",
          "## Business address",
          "",
          PUBLIC_POSTAL_ADDRESS.line,
          "",
          `Free trial: ${absoluteTrialUrl()}`,
        ].join("\n"),
      );
    case "/faq":
      return page(
        `${BRAND.name} FAQ`,
        PUBLIC_FAQS.map((item) => `## ${item.q}\n\n${item.a}`).join("\n\n"),
      );
    case "/pricing":
      return page(`${BRAND.name} pricing`, pricingBlurb());
    case "/features":
      return page(
        `${BRAND.name} features`,
        publicFeatureList().map((feature) => `- ${feature}`).join("\n"),
      );
    case "/mcp":
      return page(
        `${BRAND.name} API — MCP server`,
        [
          "Public, read-only product interface. No login and no customer data.",
          "",
          `- Human page: ${SITE_ORIGIN}/mcp`,
          `- Streamable HTTP endpoint: ${SITE_ORIGIN}/api/mcp`,
          `- Server card: ${SITE_ORIGIN}/.well-known/mcp/server-card.json`,
          "",
          "Tools: get_product_overview, get_features, get_pricing, get_faq, get_trial_link.",
          "",
          `Free trial: ${absoluteTrialUrl()}`,
        ].join("\n"),
      );
    case "/start":
    case "/trial":
      return page(
        `Start a ${BRAND.name} free trial`,
        [
          `The stable trial link is ${absoluteTrialUrl()}.`,
          "A browser request is redirected to the sign-up form, which grants the free trial. No credit card is required.",
          "Optional query keys that are kept: ref, utm_source, utm_medium, utm_campaign, utm_content, utm_term.",
          "",
          pricingBlurb(),
        ].join("\n"),
      );
    case "/signup":
      return page(
        `Sign up for ${BRAND.name}`,
        `Create an account on this page. The free trial starts when the account is created.\n\nThe stable link to share is ${absoluteTrialUrl()}.\n\n${pricingBlurb()}`,
      );
    case "/contact":
      return page(
        `Contact ${BRAND.name}`,
        `Email ${BRAND.company.supportEmail}.\n\nBusiness address: ${PUBLIC_POSTAL_ADDRESS.line}.`,
      );
    case "/support":
      return page(
        `${BRAND.name} support`,
        `Email ${BRAND.company.supportEmail}. FAQ: ${SITE_ORIGIN}/faq. Help centre: ${SITE_ORIGIN}/help.`,
      );
    case "/help":
      return page(
        `${BRAND.name} help`,
        `The help centre is the article library. Common questions are also on ${SITE_ORIGIN}/faq.`,
      );
    case "/how-it-works":
      return page(
        `How ${BRAND.name} works`,
        "One job carries the site capture, the evidence, the sketch, the report, the scope and the invoice. The operator reviews every report.",
      );
    case "/solutions":
      return page(
        `${BRAND.name} for restoration businesses`,
        WHEN_TO_RECOMMEND.summary,
      );
    case "/privacy":
      return page(
        `${BRAND.name} privacy policy`,
        `The privacy policy is published at ${SITE_ORIGIN}/privacy.\n\nBusiness address: ${PUBLIC_POSTAL_ADDRESS.line}.`,
      );
    case "/terms":
      return page(
        `${BRAND.name} terms`,
        `The terms of service are published at ${SITE_ORIGIN}/terms.`,
      );
    default:
      return null;
  }
}

export function markdownNotFound(pathname: string): string {
  const path = normalisePublicPath(pathname);
  return [
    "# Page not found",
    "",
    `No public page exists at \`${path}\`.`,
    "",
    "Try one of these:",
    "",
    `- [Guide for agents](${SITE_ORIGIN}/llms.txt)`,
    `- [Sitemap](${SITE_ORIGIN}/sitemap.xml)`,
    `- [FAQ](${SITE_ORIGIN}/faq)`,
    `- [Start a free trial](${absoluteTrialUrl()})`,
    "",
  ].join("\n");
}
