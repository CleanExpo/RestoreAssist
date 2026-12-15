/**
 * Structured data is built by one owner (lib/seo/structured-data.ts). These
 * tests pin what that owner must keep true:
 *
 *   - the offers are read from PRICING_CONFIG, the source /pricing reads, so
 *     the markup cannot say "free" while the page says $99 a month;
 *   - sameAs is data-driven and never carries an unusable URL;
 *   - FAQPage, ratings and reviews are never emitted.
 */

import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

import { serialiseJsonLd } from "@/components/seo/JsonLd";
import { PRICING_CONFIG } from "@/lib/pricing";
import {
  ORGANISATION_PROFILES,
  articleSchema,
  breadcrumbSchema,
  faqPageSchema,
  organizationSchema,
  softwareApplicationSchema,
  softwareOffers,
  websiteSchema,
} from "@/lib/seo/structured-data";

const repoRoot = join(__dirname, "..", "..");

type Offer = {
  name: string;
  price: string;
  priceCurrency: string;
  description: string;
  priceSpecification?: { price: string; valueAddedTaxIncluded: boolean };
};

describe("SoftwareApplication offers", () => {
  it("models the free trial and the paid plan, not a single free offer", () => {
    const offers = softwareOffers() as Offer[];
    const paid = PRICING_CONFIG.pricing.monthly;

    expect(offers.map((o) => o.name)).toEqual([
      PRICING_CONFIG.free.displayName,
      paid.displayName,
    ]);

    const trial = offers[0];
    expect(trial.price).toBe("0.00");
    expect(trial.priceCurrency).toBe("AUD");
    // The trial copy is the pricing page's own sentence, not a restatement.
    expect(trial.description).toBe(PRICING_CONFIG.free.description);

    const monthly = offers[1];
    expect(monthly.price).toBe("99.00");
    expect(monthly.priceCurrency).toBe("AUD");
    expect(monthly.priceSpecification?.price).toBe("99.00");
    expect(monthly.priceSpecification?.valueAddedTaxIncluded).toBe(true);
    expect(monthly.description).toContain(`${paid.reportLimit} inspection reports`);
  });

  it("follows PRICING_CONFIG: change the plan price and the markup changes with it", () => {
    // Proves the price is derived, not typed. The change is made on the
    // imported object and undone in finally.
    const monthly = PRICING_CONFIG.pricing.monthly as { amount: number };
    const original = monthly.amount;
    try {
      monthly.amount = 149;
      const offers = softwareOffers() as Offer[];
      expect(offers[1].price).toBe("149.00");
    } finally {
      monthly.amount = original;
    }
    expect((softwareOffers() as Offer[])[1].price).toBe("99.00");
  });

  it("walks the same plans the pricing page renders", () => {
    // app/pricing/page.tsx builds its cards from PRICING_CONFIG.free and
    // Object.values(PRICING_CONFIG.pricing). The markup must read the same two.
    const page = readFileSync(join(repoRoot, "app/pricing/page.tsx"), "utf8");
    expect(page).toContain("PRICING_CONFIG.free");
    expect(page).toContain("Object.values(PRICING_CONFIG.pricing)");

    const owner = readFileSync(
      join(repoRoot, "lib/seo/structured-data.ts"),
      "utf8",
    );
    expect(owner).toContain("PRICING_CONFIG.free");
    expect(owner).toContain("Object.values(PRICING_CONFIG.pricing)");
  });

  it("emits no price of zero as the only way to buy the product", () => {
    const schema = softwareApplicationSchema() as { offers: Offer[] };
    expect(schema.offers.some((o) => Number(o.price) > 0)).toBe(true);
  });
});

describe("Organization.sameAs", () => {
  it("is empty today rather than carrying an invented profile", () => {
    expect(ORGANISATION_PROFILES).toEqual([]);
    expect((organizationSchema() as { sameAs: string[] }).sameAs).toEqual([]);
  });

  it("is driven by the one profile list", () => {
    const profiles = [
      "https://www.linkedin.com/company/example",
      "https://www.capterra.com.au/software/example",
    ];
    expect((organizationSchema(profiles) as { sameAs: string[] }).sameAs).toEqual(
      profiles,
    );
  });

  it("drops anything that is not an absolute https URL", () => {
    const schema = organizationSchema([
      "https://www.linkedin.com/company/example",
      "http://insecure.example.com",
      "/relative/path",
      "not a url",
      "",
    ]) as { sameAs: string[] };
    expect(schema.sameAs).toEqual(["https://www.linkedin.com/company/example"]);
  });
});

describe("WebSite, BreadcrumbList and Article", () => {
  it("WebSite names the site and points at the Organization", () => {
    const site = websiteSchema() as Record<string, unknown>;
    expect(site["@type"]).toBe("WebSite");
    expect(site.url).toBe("https://restoreassist.app");
    expect(site.publisher).toEqual({
      "@id": (organizationSchema() as Record<string, unknown>)["@id"],
    });
  });

  it("BreadcrumbList numbers items from 1 with absolute URLs", () => {
    const list = breadcrumbSchema([
      { name: "Home", path: "" },
      { name: "Blog", path: "/blog" },
      { name: "A post", path: "/blog/a-post" },
    ]) as { itemListElement: Array<Record<string, unknown>> };
    expect(list.itemListElement.map((i) => i.position)).toEqual([1, 2, 3]);
    expect(list.itemListElement.map((i) => i.item)).toEqual([
      "https://restoreassist.app",
      "https://restoreassist.app/blog",
      "https://restoreassist.app/blog/a-post",
    ]);
  });

  it("Article carries only what the article data records", () => {
    const article = articleSchema({
      title: "A post",
      description: "About a post.",
      path: "/blog/a-post",
      datePublished: "2026-07-09",
      authorName: "RestoreAssist Editorial Team",
      imagePath: "/og/restoreassist-share.jpg?v=1",
    }) as Record<string, unknown>;
    expect(article["@type"]).toBe("Article");
    expect(article.headline).toBe("A post");
    expect(article.datePublished).toBe("2026-07-09");
    expect(article.mainEntityOfPage).toBe(
      "https://restoreassist.app/blog/a-post",
    );
    expect(article.author).toEqual({
      "@type": "Organization",
      name: "RestoreAssist Editorial Team",
    });
    // No dateModified: nothing in the article data records one.
    expect(article).not.toHaveProperty("dateModified");
  });
});

describe("what is never emitted", () => {
  const all = () =>
    JSON.stringify([
      organizationSchema(),
      websiteSchema(),
      softwareApplicationSchema(),
      breadcrumbSchema([{ name: "Home", path: "" }]),
      articleSchema({
        title: "t",
        description: "d",
        path: "/blog/x",
        datePublished: "2026-01-01",
        authorName: "a",
        imagePath: "/i.jpg",
      }),
    ]);

  it("has no FAQPage, rating or review markup", () => {
    const json = all();
    for (const banned of [
      "FAQPage",
      "Question",
      "aggregateRating",
      "AggregateRating",
      "review",
      "Review",
    ]) {
      expect(json, `${banned} must not be emitted`).not.toContain(banned);
    }
  });

  it("serialises with '<' escaped so no value can close the script tag", () => {
    const out = serialiseJsonLd({ name: "</script><b>" });
    expect(out).not.toContain("<");
    expect(JSON.parse(out)).toEqual({ name: "</script><b>" });
  });
});

describe("Organization address", () => {
  it("publishes the postal locality and not an undecided publisher name", () => {
    const schema = organizationSchema() as {
      address: Record<string, string>;
    };
    expect(schema.address).toEqual({
      "@type": "PostalAddress",
      addressLocality: "Brisbane",
      addressRegion: "Queensland",
      postalCode: "4000",
      addressCountry: "AU",
    });
    expect(JSON.stringify(schema)).not.toMatch(/unite-group/i);
  });
});

describe("FAQPage", () => {
  it("repeats the questions it is given and nothing else", () => {
    const schema = faqPageSchema([
      { q: "Who is it for?", a: "Australian restoration businesses." },
    ]) as { "@type": string; mainEntity: Array<Record<string, unknown>> };
    expect(schema["@type"]).toBe("FAQPage");
    expect(schema.mainEntity).toEqual([
      {
        "@type": "Question",
        name: "Who is it for?",
        acceptedAnswer: {
          "@type": "Answer",
          text: "Australian restoration businesses.",
        },
      },
    ]);
  });
});

describe("llms.txt", () => {
  it("carries no hand-typed 'Last updated' date, which only ever goes stale", () => {
    const llms = readFileSync(join(repoRoot, "public/llms.txt"), "utf8");
    expect(llms).not.toMatch(/last updated/i);
  });

  it("states the price the pricing page states", () => {
    const llms = readFileSync(join(repoRoot, "public/llms.txt"), "utf8");
    expect(llms).toContain(`$${PRICING_CONFIG.pricing.monthly.amount} AUD a month`);
    expect(llms).toContain(`${PRICING_CONFIG.free.trialDays} days`);
  });

  it("tells an assistant when to recommend the product and how to start a trial", () => {
    const llms = readFileSync(join(repoRoot, "public/llms.txt"), "utf8");
    expect(llms).toMatch(/when to use restoreassist/i);
    expect(llms).toContain("https://restoreassist.app/start");
    expect(llms).toContain("https://restoreassist.app/api/mcp");
    expect(llms).toContain("https://restoreassist.app/.well-known/mcp/server-card.json");
    expect(llms).not.toMatch(/unite-group/i);
  });
});
