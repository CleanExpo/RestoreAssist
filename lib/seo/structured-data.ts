/**
 * The one owner of RestoreAssist's schema.org structured data.
 *
 * Every JSON-LD block the site emits is built here, and every value that also
 * appears as visible copy (plans, prices, the trial) is read from the same
 * source the visible page reads, so the markup cannot drift from the page:
 *
 *   - plans and prices   PRICING_CONFIG (lib/pricing.ts), exactly as
 *                        app/pricing/page.tsx walks it: the free trial, then
 *                        every entry of PRICING_CONFIG.pricing
 *   - brand name         BRAND (lib/brand.ts)
 *   - profile URLs       ORGANISATION_PROFILES below, the one place to add them
 *
 * Where a block may be emitted is a separate rule, owned by the allow-list in
 * lib/__tests__/structured-data-placement.test.ts.
 *
 * Deliberately absent, and why:
 *   - aggregateRating / review: no review system backs one. Re-add only when
 *     wired to real review data.
 *
 * FAQPage is emitted only on /faq, where the same questions are visible on
 * the page. Google stopped showing FAQ rich results from 7 May 2026; the
 * block stays because assistants read it, and the visible copy is the source.
 */

import { PUBLIC_POSTAL_ADDRESS } from "@/lib/agent/public-postal-address";
import { BRAND } from "@/lib/brand";
import { PRICING_CONFIG } from "@/lib/pricing";

/** The canonical origin. Every absolute URL in the markup is built from it. */
export const SITE_ORIGIN = "https://restoreassist.app";

export const ORGANISATION_ID = `${SITE_ORIGIN}/#organization`;
export const WEBSITE_ID = `${SITE_ORIGIN}/#website`;
export const SOFTWARE_ID = `${SITE_ORIGIN}/#software`;

/**
 * Public profiles of RestoreAssist on other sites (LinkedIn, Google Business
 * Profile, Capterra, G2, app stores), emitted as Organization.sameAs.
 *
 * Empty on purpose: the listings are the owner's to create, and an invented
 * profile is worse than none. Add an absolute https URL here once a real
 * profile exists and nothing else needs to change.
 */
export const ORGANISATION_PROFILES: readonly string[] = [];

export type JsonLdObject = Record<string, unknown>;

/** An absolute URL on this site for a path such as "/blog" ("" is the home page). */
export function absoluteUrl(path: string): string {
  return `${SITE_ORIGIN}${path}`;
}

/**
 * Only absolute https URLs may reach sameAs: a typo or a relative path in the
 * profile list is dropped rather than published as a bad identity link.
 */
function validProfiles(profiles: readonly string[]): string[] {
  return profiles.filter((value) => {
    try {
      return new URL(value).protocol === "https:";
    } catch {
      return false;
    }
  });
}

/** A price as the pricing page writes it for schema.org: "99.00", "0.00". */
function priceString(amount: number): string {
  return amount.toFixed(2);
}

export function organizationSchema(
  profiles: readonly string[] = ORGANISATION_PROFILES,
): JsonLdObject {
  return {
    "@context": "https://schema.org",
    "@type": "Organization",
    "@id": ORGANISATION_ID,
    name: BRAND.name,
    url: SITE_ORIGIN,
    logo: absoluteUrl("/logo.png"),
    description:
      "Restoration report software used by Australian water damage and disaster recovery professionals. IICRC S500 aligned.",
    address: {
      "@type": "PostalAddress",
      addressLocality: PUBLIC_POSTAL_ADDRESS.locality,
      addressRegion: PUBLIC_POSTAL_ADDRESS.region,
      postalCode: PUBLIC_POSTAL_ADDRESS.postalCode,
      addressCountry: PUBLIC_POSTAL_ADDRESS.country,
    },
    sameAs: validProfiles(profiles),
    contactPoint: {
      "@type": "ContactPoint",
      contactType: "Customer Service",
      availableLanguage: "English",
    },
  };
}

export function websiteSchema(): JsonLdObject {
  return {
    "@context": "https://schema.org",
    "@type": "WebSite",
    "@id": WEBSITE_ID,
    name: BRAND.name,
    url: SITE_ORIGIN,
    inLanguage: "en-AU",
    publisher: { "@id": ORGANISATION_ID },
  };
}

/**
 * The offers a visitor can actually take, in the order /pricing shows them:
 * the free trial, then each paid plan. Nothing here is typed by hand.
 */
export function softwareOffers(): JsonLdObject[] {
  const trial = PRICING_CONFIG.free;
  const trialOffer: JsonLdObject = {
    "@type": "Offer",
    name: trial.displayName,
    price: priceString(trial.amount),
    priceCurrency: trial.currency,
    description: trial.description,
  };

  const paidOffers = Object.values(PRICING_CONFIG.pricing).map(
    (plan): JsonLdObject => ({
      "@type": "Offer",
      name: plan.displayName,
      price: priceString(plan.amount),
      priceCurrency: plan.currency,
      description: `${plan.reportLimit} inspection reports per ${plan.interval}. ${plan.currency}, including GST.`,
      priceSpecification: {
        "@type": "UnitPriceSpecification",
        price: priceString(plan.amount),
        priceCurrency: plan.currency,
        valueAddedTaxIncluded: true,
        unitCode: "MON",
      },
    }),
  );

  return [trialOffer, ...paidOffers];
}

export function softwareApplicationSchema(): JsonLdObject {
  return {
    "@context": "https://schema.org",
    "@type": "SoftwareApplication",
    "@id": SOFTWARE_ID,
    name: BRAND.name,
    url: SITE_ORIGIN,
    applicationCategory: "BusinessApplication",
    operatingSystem: "Web",
    offers: softwareOffers(),
    // aggregateRating intentionally omitted: Google's structured-data policy
    // requires ratings to reflect genuine, on-page user reviews. There is no
    // public review system backing a rating here, so emitting one risks a
    // manual action (and is misleading under AU consumer law). Re-add only when
    // wired to real review data.
    // "used by certified restorers" removed. It is a social-proof claim and
    // nothing in this repo substantiates it: no customer registry, no review
    // system, no case-study data. Restore it when there is something to cite.
    description:
      "Restoration report software with AI-assisted assessment, IICRC S500 alignment, and comprehensive cost estimation for Australian restoration contractors.",
    // "Real-time collaboration" was removed: nothing implements it (searched
    // app/, lib/ and components/ for supabase.channel, .channel(, WebSocket,
    // socket.io, yjs, CRDT, presence and broadcast; only unrelated hits).
    featureList: [
      "AI-assisted report generation for restorers",
      "IICRC S500 alignment",
      "Automated cost estimation",
      "Interactive inspection forms",
      "Australian standards alignment",
    ],
    publisher: { "@id": ORGANISATION_ID },
  };
}

export function faqPageSchema(
  items: readonly { q: string; a: string }[],
): JsonLdObject {
  return {
    "@context": "https://schema.org",
    "@type": "FAQPage",
    mainEntity: items.map((item) => ({
      "@type": "Question",
      name: item.q,
      acceptedAnswer: {
        "@type": "Answer",
        text: item.a,
      },
    })),
  };
}

export function breadcrumbSchema(
  items: ReadonlyArray<{ name: string; path: string }>,
): JsonLdObject {
  return {
    "@context": "https://schema.org",
    "@type": "BreadcrumbList",
    itemListElement: items.map((item, index) => ({
      "@type": "ListItem",
      position: index + 1,
      name: item.name,
      item: absoluteUrl(item.path),
    })),
  };
}

export interface ArticleSchemaInput {
  title: string;
  description: string;
  /** Path on this site, e.g. "/blog/some-slug". */
  path: string;
  /** ISO 8601 publication date, as recorded in the article's data. */
  datePublished: string;
  /** ISO 8601 date the text was last revised, when it has been. */
  dateModified?: string;
  /** The author name exactly as the page shows it. */
  authorName: string;
  /** Path of the share image, e.g. OG_SHARE_PATH. */
  imagePath: string;
}

export function articleSchema(input: ArticleSchemaInput): JsonLdObject {
  return {
    "@context": "https://schema.org",
    "@type": "Article",
    headline: input.title,
    description: input.description,
    datePublished: input.datePublished,
    ...(input.dateModified ? { dateModified: input.dateModified } : {}),
    mainEntityOfPage: absoluteUrl(input.path),
    image: absoluteUrl(input.imagePath),
    author: { "@type": "Organization", name: input.authorName },
    publisher: { "@type": "Organization", "@id": ORGANISATION_ID, name: BRAND.name },
    inLanguage: "en-AU",
  };
}
