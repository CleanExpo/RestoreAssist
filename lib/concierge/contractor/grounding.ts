import {
  getPilotHelpArticle,
  PILOT_CONCIERGE_INTRO,
  PILOT_HELP_ARTICLES,
  type PilotHelpTopic,
} from "@/lib/concierge/pilot-help";
import type { ContractorConciergePageContext } from "./types";

const TOPIC_KEYWORDS: Record<PilotHelpTopic, RegExp> = {
  inspection: /\b(inspection|job|intake|submit|nir|claim)\b/i,
  capture: /\b(photo|moisture|reading|capture|field|upload|camera)\b/i,
  portal: /\b(portal|client|homeowner|job link|invite)\b/i,
  integrations: /\b(zoho|xero|ascora|sync|oauth|connect|integration|crm)\b/i,
  privacy: /\b(privacy|data|residen|gdpr|storage|retention)\b/i,
  support: /\b(help|support|block|stuck|error|ticket)\b/i,
};

function articleBlock(slug: string, title: string, sections: { heading: string; body: string }[]) {
  const body = sections.map((s) => `### ${s.heading}\n${s.body}`).join("\n\n");
  return `## ${title} (pilot-help/${slug})\n${body}`;
}

export function buildPilotHelpCorpus(
  query: string,
  helpArticleSlug?: string,
  pageContext: ContractorConciergePageContext = "unknown",
): string {
  const blocks = [
    PILOT_CONCIERGE_INTRO,
    "Dashboard help index: /dashboard/help",
    "Integrations: /dashboard/integrations",
    "Support tickets: /dashboard/support",
  ];

  if (helpArticleSlug) {
    const article = getPilotHelpArticle(helpArticleSlug);
    if (article) {
      blocks.push(articleBlock(article.slug, article.title, article.sections));
    }
  }

  const matched = new Set<PilotHelpTopic>();
  for (const [topic, re] of Object.entries(TOPIC_KEYWORDS) as [PilotHelpTopic, RegExp][]) {
    if (re.test(query)) matched.add(topic);
  }
  if (matched.size === 0) {
    for (const t of defaultTopicsForContractorPage(pageContext)) matched.add(t);
  }

  const articles = PILOT_HELP_ARTICLES.filter((a) =>
    a.topics.some((t) => matched.has(t)),
  );
  const pool = articles.length > 0 ? articles : PILOT_HELP_ARTICLES;

  for (const article of pool.slice(0, 5)) {
    if (helpArticleSlug && article.slug === helpArticleSlug) continue;
    blocks.push(articleBlock(article.slug, article.title, article.sections));
  }

  return blocks.join("\n\n---\n\n");
}

function defaultTopicsForContractorPage(
  context: ContractorConciergePageContext,
): PilotHelpTopic[] {
  switch (context) {
    case "dashboard.integrations":
      return ["integrations", "support"];
    case "dashboard.field":
    case "dashboard.inspection":
      return ["capture", "inspection"];
    case "dashboard.clients":
      return ["portal", "inspection"];
    case "dashboard.reports":
      return ["inspection", "support"];
    default:
      return ["inspection", "support"];
  }
}

export function pageContextHints(context: ContractorConciergePageContext): string {
  switch (context) {
    case "dashboard.integrations":
      return "The user is on Integrations (connectors, Zoho/Xero/Ascora).";
    case "dashboard.field":
      return "The user is in the field hub (capture, moisture, photos).";
    case "dashboard.inspection":
      return "The user is on a single inspection job page.";
    case "dashboard.inspections":
      return "The user is browsing the inspections list.";
    case "dashboard.reports":
      return "The user is in Reports.";
    case "dashboard.help":
      return "The user is reading dashboard help articles.";
    case "dashboard.clients":
      return "The user is managing clients.";
    default:
      return "The user is somewhere in the contractor dashboard.";
  }
}

export function suggestedQuestionsForContractorContext(
  context: ContractorConciergePageContext,
): string[] {
  switch (context) {
    case "dashboard.integrations":
      return [
        "How do I connect Zoho CRM in the pilot?",
        "Where do I see if sync succeeded?",
        "Integrations health shows fail — what now?",
      ];
    case "dashboard.field":
    case "dashboard.inspection":
      return [
        "Where do I add moisture readings?",
        "How do photos get chain-of-custody?",
        "How do I submit this job to the office?",
      ];
    case "dashboard.clients":
      return [
        "How do I send a client portal link?",
        "Job link vs portal account?",
      ];
    default:
      return [
        "How do I start a new inspection?",
        "My Zoho connect failed — what should I check?",
        "Where is privacy and data residency explained?",
      ];
  }
}

export function followUpQuestionsForContractorContext(
  context: ContractorConciergePageContext,
): string[] {
  return suggestedQuestionsForContractorContext(context).slice(0, 2);
}

/** Map URL pathname to concierge context. */
export function contractorContextFromPathname(pathname: string): ContractorConciergePageContext {
  if (pathname.startsWith("/dashboard/integrations")) return "dashboard.integrations";
  if (pathname.match(/^\/dashboard\/inspections\/[^/]+/)) {
    if (pathname.includes("/field")) return "dashboard.field";
    return "dashboard.inspection";
  }
  if (pathname.startsWith("/dashboard/inspections")) return "dashboard.inspections";
  if (pathname.startsWith("/dashboard/reports")) return "dashboard.reports";
  if (pathname.startsWith("/dashboard/help")) return "dashboard.help";
  if (pathname.startsWith("/dashboard/clients")) return "dashboard.clients";
  if (pathname === "/dashboard" || pathname === "/dashboard/") return "dashboard.home";
  return "unknown";
}