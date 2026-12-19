/**
 * The FAQ structured data is judged on what the page renders, not on which
 * files mention the component name (a file can import FaqPageSchema and never
 * render it, or another emitter can output FAQPage by mistake). This renders
 * the FAQ page and every other JSON-LD emitter and reads the script blocks.
 */

import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import type { ReactNode } from "react";

vi.mock("@/components/landing/home", () => ({
  MarketingShell: ({ children }: { children: ReactNode }) => <>{children}</>,
}));

import FaqPage from "@/app/faq/page";
import * as emitters from "@/components/seo/JsonLd";
import {
  ArticleSchema,
  BreadcrumbSchema,
  OrganizationSchema,
  SoftwareApplicationSchema,
  WebSiteSchema,
} from "@/components/seo/JsonLd";
import { PUBLIC_FAQS } from "@/lib/agent/public-faq";

type Block = { "@type"?: string; mainEntity?: { name: string; acceptedAnswer: { text: string } }[] };

function jsonLdBlocks(markup: string): Block[] {
  const blocks: Block[] = [];
  const pattern = /<script type="application\/ld\+json">([\s\S]*?)<\/script>/g;
  for (const match of markup.matchAll(pattern)) {
    blocks.push(JSON.parse(match[1].replace(/\\u003c/g, "<")) as Block);
  }
  return blocks;
}

function visibleText(markup: string): string {
  return markup
    .replace(/<script[\s\S]*?<\/script>/g, "")
    .replace(/<[^>]+>/g, " ")
    .replace(/&amp;/g, "&")
    .replace(/&#x27;|&#39;/g, "'")
    .replace(/&quot;/g, '"')
    .replace(/\s+/g, " ");
}

describe("FAQPage structured data, as rendered", () => {
  it("is one FAQPage on /faq that matches every visible question and answer", () => {
    const markup = renderToStaticMarkup(<FaqPage />);
    const faqBlocks = jsonLdBlocks(markup).filter((b) => b["@type"] === "FAQPage");
    expect(faqBlocks).toHaveLength(1);
    const entities = faqBlocks[0].mainEntity ?? [];
    expect(entities).toHaveLength(PUBLIC_FAQS.length);
    const text = visibleText(markup);
    for (const item of PUBLIC_FAQS) {
      const entity = entities.find((e) => e.name === item.q);
      expect(entity, `no structured entry for "${item.q}"`).toBeDefined();
      expect(entity?.acceptedAnswer.text).toBe(item.a);
      expect(text, `question not visible: ${item.q}`).toContain(item.q);
      expect(text, `answer not visible: ${item.q}`).toContain(item.a);
    }
  });

  it("is not emitted by any other JSON-LD component", () => {
    const others: Record<string, { element: ReactNode; type: string }> = {
      OrganizationSchema: { element: <OrganizationSchema />, type: "Organization" },
      WebSiteSchema: { element: <WebSiteSchema />, type: "WebSite" },
      SoftwareApplicationSchema: {
        element: <SoftwareApplicationSchema />,
        type: "SoftwareApplication",
      },
      BreadcrumbSchema: {
        element: <BreadcrumbSchema items={[{ name: "Home", path: "/" }]} />,
        type: "BreadcrumbList",
      },
      ArticleSchema: {
        element: (
          <ArticleSchema
            title="A title"
            description="A description"
            path="/blog/a-title"
            datePublished="2026-01-01"
            authorName="An author"
            imagePath="/og.png"
          />
        ),
        type: "Article",
      },
    };
    // Every emitter the module exports, apart from the FAQ emitter itself,
    // must be in the table: a new emitter fails here until it is rendered.
    const exported = Object.keys(emitters).filter(
      (name) => /Schema$/.test(name) && name !== "FaqPageSchema",
    );
    expect(exported.sort()).toEqual(Object.keys(others).sort());
    for (const [name, { element, type }] of Object.entries(others)) {
      const types = jsonLdBlocks(renderToStaticMarkup(element)).map((b) => b["@type"]);
      // Positive control: the emitter rendered the type it is meant to.
      expect(types, name).toContain(type);
      expect(types, name).not.toContain("FAQPage");
    }
  });
});
