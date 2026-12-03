import { describe, expect, it } from "vitest";
import {
  buildConciergeHelpCorpus,
  pageContextHints,
  suggestedQuestionsForContext,
} from "../grounding";
import { CLIENT_HELP_ARTICLES } from "@/lib/portal/client-help";

describe("buildConciergeHelpCorpus", () => {
  it("includes index paths and never returns an empty corpus", () => {
    const corpus = buildConciergeHelpCorpus("random");
    expect(corpus.length).toBeGreaterThan(200);
    expect(corpus).toContain("/portal/help");
    expect(corpus).toContain("/portal/recovery");
  });

  it("prioritises the open help article when slug is provided", () => {
    const slug = CLIENT_HELP_ARTICLES[0]!.slug;
    const article = CLIENT_HELP_ARTICLES[0]!;
    const corpus = buildConciergeHelpCorpus("login", slug);
    expect(corpus).toContain(article.title);
    expect(corpus).toContain(`/portal/help/${slug}`);
  });

  it("uses page context when the query has no topic keywords", () => {
    const corpus = buildConciergeHelpCorpus("hello", undefined, "portal.recovery");
    expect(corpus).toMatch(/expired|recovery|access/i);
  });

  it("filters articles by topic keywords in the user query", () => {
    const corpus = buildConciergeHelpCorpus("how do I approve scope");
    const approvalArticle = CLIENT_HELP_ARTICLES.find((a) =>
      a.topics.includes("approvals"),
    );
    expect(approvalArticle).toBeDefined();
    expect(corpus).toContain(approvalArticle!.title);
  });
});

describe("pageContextHints", () => {
  it("describes login without contractor paths", () => {
    const hint = pageContextHints("portal.login");
    expect(hint.toLowerCase()).toContain("sign-in");
    expect(hint).not.toMatch(/dashboard/i);
  });
});

describe("suggestedQuestionsForContext", () => {
  it("returns recovery-oriented prompts on login", () => {
    const qs = suggestedQuestionsForContext("portal.login");
    expect(qs.length).toBeGreaterThan(0);
    expect(qs.some((q) => /expired|link/i.test(q))).toBe(true);
  });
});