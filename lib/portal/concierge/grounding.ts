import {
  CLIENT_HELP_ARTICLES,
  CLIENT_HELP_INDEX_INTRO,
  getClientHelpArticle,
  type ClientHelpTopic,
} from "@/lib/portal/client-help";
import { PORTAL_PATHS } from "@/lib/portal/recovery-paths";
import { defaultTopicsForPage } from "./context-articles";
import type { ConciergePageContext } from "./types";

const TOPIC_KEYWORDS: Record<ClientHelpTopic, RegExp> = {
  access: /\b(access|login|sign\s*in|invite|expired|link|password|recovery)\b/i,
  reports: /\b(report|pdf|download|read)\b/i,
  approvals: /\b(approv|authorit|sign|scope|estimate)\b/i,
  invoices: /\b(invoice|pay|payment|gst|amount)\b/i,
  support: /\b(help|contact|technician|contractor|support)\b/i,
};

function articleToBlock(slug: string, title: string, sections: { heading: string; body: string }[]) {
  const body = sections
    .map((s) => `### ${s.heading}\n${s.body}`)
    .join("\n\n");
  return `## ${title} (${PORTAL_PATHS.help}/${slug})\n${body}`;
}

/** Approved client-portal help only — no contractor dashboard content. */
export function buildConciergeHelpCorpus(
  query: string,
  helpArticleSlug?: string,
  pageContext: ConciergePageContext = "unknown",
): string {
  const blocks: string[] = [
    `Client portal help index: ${CLIENT_HELP_INDEX_INTRO}`,
    `Recovery: ${PORTAL_PATHS.recovery}`,
    `Help home: ${PORTAL_PATHS.help}`,
    `Client sign-in: ${PORTAL_PATHS.login}`,
  ];

  if (helpArticleSlug) {
    const article = getClientHelpArticle(helpArticleSlug);
    if (article) {
      blocks.push(articleToBlock(article.slug, article.title, article.sections));
    }
  }

  const matchedTopics = new Set<ClientHelpTopic>();
  for (const [topic, re] of Object.entries(TOPIC_KEYWORDS) as [
    ClientHelpTopic,
    RegExp,
  ][]) {
    if (re.test(query)) matchedTopics.add(topic);
  }

  if (matchedTopics.size === 0) {
    for (const topic of defaultTopicsForPage(pageContext)) {
      matchedTopics.add(topic);
    }
  }

  const articles = CLIENT_HELP_ARTICLES.filter((a) =>
    a.topics.some((t) => matchedTopics.has(t)),
  );

  const pool = articles.length > 0 ? articles : CLIENT_HELP_ARTICLES;

  for (const article of pool.slice(0, 4)) {
    if (helpArticleSlug && article.slug === helpArticleSlug) continue;
    blocks.push(articleToBlock(article.slug, article.title, article.sections));
  }

  return blocks.join("\n\n---\n\n");
}

export function pageContextHints(context: ConciergePageContext): string {
  switch (context) {
    case "portal.help":
    case "portal.help.index":
      return "The customer is browsing the client help index.";
    case "portal.help.article":
      return "The customer is reading a specific help article.";
    case "portal.job":
      return "The customer is on a job link (/portal/...) viewing one restoration job.";
    case "portal.learn":
      return "The customer is on educational content about restoration during their job.";
    case "portal.account":
      return "The customer is signed in and viewing their report list.";
    case "portal.login":
      return "The customer is on the client portal sign-in page.";
    case "portal.recovery":
      return "The customer is recovering access (expired link or invitation).";
    case "portal.invoice":
      return "The customer opened an invoice link from their contractor.";
    default:
      return "The customer is in the client portal area.";
  }
}

export function suggestedQuestionsForContext(
  context: ConciergePageContext,
): string[] {
  switch (context) {
    case "portal.recovery":
    case "portal.login":
      return [
        "My job link expired — what do I do?",
        "How is a job link different from a portal account?",
        "Who do I contact for access?",
      ];
    case "portal.job":
    case "portal.learn":
      return [
        "Why don't I see a report yet?",
        "How do I upload photos for my contractor?",
        "Who should I call about drying progress?",
      ];
    case "portal.account":
      return [
        "Where do I approve scope or costs?",
        "How do I download my report PDF?",
        "My report list is empty — is something wrong?",
      ];
    case "portal.invoice":
      return [
        "Is this invoice separate from my job page?",
        "Who do I ask about the amount on this invoice?",
      ];
    case "portal.help.index":
    case "portal.help.article":
      return [
        "Which help article covers expired job links?",
        "Where do I sign in after I accept an invite?",
      ];
    default:
      return [
        "How do I recover an expired job link?",
        "What's the difference between a job link and signing in?",
        "Who do I contact about my restoration job?",
      ];
  }
}

/** Short follow-ups shown after the first exchange (same screen). */
export function followUpQuestionsForContext(
  context: ConciergePageContext,
): string[] {
  return suggestedQuestionsForContext(context).slice(0, 2);
}