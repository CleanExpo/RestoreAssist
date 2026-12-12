/**
 * JSON-LD structured data components for SEO.
 *
 * Every block is built by lib/seo/structured-data.ts, the one owner of the
 * markup. These components only render it. Where each one may appear is
 * enforced by lib/__tests__/structured-data-placement.test.ts: none of them
 * belongs in a layout shared with login, portal or token routes.
 */

import {
  articleSchema,
  breadcrumbSchema,
  faqPageSchema,
  organizationSchema,
  softwareApplicationSchema,
  websiteSchema,
  type ArticleSchemaInput,
  type JsonLdObject,
} from "@/lib/seo/structured-data";

/**
 * Serialise for an inline <script>. JSON.stringify leaves "<" alone, so a
 * "</script>" inside any string value would end the block early; escaping it
 * keeps the output valid JSON with the same meaning.
 */
export function serialiseJsonLd(data: JsonLdObject): string {
  return JSON.stringify(data).replace(/</g, "\\u003c");
}

export function JsonLd({ data }: { data: JsonLdObject }) {
  return (
    // SAFE: JSON-LD structured data built by lib/seo/structured-data.ts from
    // server-controlled values; "<" is escaped so no value can close the tag.
    <script
      type="application/ld+json"
      dangerouslySetInnerHTML={{ __html: serialiseJsonLd(data) }}
    />
  );
}

export function OrganizationSchema() {
  return <JsonLd data={organizationSchema()} />;
}

export function WebSiteSchema() {
  return <JsonLd data={websiteSchema()} />;
}

export function SoftwareApplicationSchema() {
  return <JsonLd data={softwareApplicationSchema()} />;
}

export function BreadcrumbSchema({
  items,
}: {
  items: ReadonlyArray<{ name: string; path: string }>;
}) {
  return <JsonLd data={breadcrumbSchema(items)} />;
}

export function ArticleSchema(props: ArticleSchemaInput) {
  return <JsonLd data={articleSchema(props)} />;
}

export function FaqPageSchema({
  items,
}: {
  items: readonly { q: string; a: string }[];
}) {
  return <JsonLd data={faqPageSchema(items)} />;
}
