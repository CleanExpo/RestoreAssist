/**
 * Where structured data may be emitted. The Organization and SoftwareApplication
 * blocks used to sit in the root layout, so they shipped on /login, /portal and
 * every token route. The design fix is an allow-list: a block appears only on a
 * file named below, and the root layout is never one of them. A new emitter
 * fails here until someone decides that page belongs on the list.
 */

import { readdirSync, readFileSync } from "node:fs";
import { join, relative, sep } from "node:path";
import { describe, expect, it } from "vitest";

const repoRoot = join(__dirname, "..", "..");

const SOURCE = /\.(ts|tsx|js|jsx|mjs)$/;
const TEST = /(__tests__|\.test\.|\.spec\.)/;

/** Every file that may render a JSON-LD component, and what it renders. */
const ALLOWED: Record<string, string> = {
  "app/page.tsx": "Organization, WebSite, SoftwareApplication (home)",
  "app/faq/page.tsx": "FAQPage (questions are visible on the page)",
  "app/features/layout.tsx": "SoftwareApplication",
  "app/pricing/layout.tsx": "SoftwareApplication",
  "app/blog/page.tsx": "BreadcrumbList",
  "app/blog/[slug]/page.tsx": "BreadcrumbList, Article",
  "app/resources/page.tsx": "BreadcrumbList",
  "app/resources/[slug]/page.tsx": "BreadcrumbList, Article",
};

function walk(dir: string, out: string[] = []): string[] {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === "node_modules" || entry.name === ".next") continue;
    const full = join(dir, entry.name);
    if (entry.isDirectory()) walk(full, out);
    else if (SOURCE.test(entry.name) && !TEST.test(full)) out.push(full);
  }
  return out;
}

function rel(file: string): string {
  return relative(repoRoot, file).split(sep).join("/");
}

const IMPORTS_JSONLD = /from\s+["']@\/components\/seo\/JsonLd["']/;

describe("structured-data placement", () => {
  const importers = ["app", "components", "lib"]
    .flatMap((d) => walk(join(repoRoot, d)))
    .filter((f) => IMPORTS_JSONLD.test(readFileSync(f, "utf8")))
    .map(rel)
    .sort();

  it("is emitted by exactly the allow-listed files", () => {
    expect(importers).toEqual(Object.keys(ALLOWED).sort());
  });

  it("is never emitted from the root layout, which wraps login, portal and token routes", () => {
    const root = readFileSync(join(repoRoot, "app/layout.tsx"), "utf8");
    expect(root).not.toMatch(/components\/seo\/JsonLd/);
    expect(root).not.toMatch(/ld\+json/);
    expect(importers).not.toContain("app/layout.tsx");
  });

  it("is never emitted under a route that declares noindex", () => {
    const noindexDirs = walk(join(repoRoot, "app"))
      .filter((f) => /\/(layout|page)\.tsx$/.test(rel(f)))
      .filter((f) => /index:\s*false/.test(readFileSync(f, "utf8")))
      .map((f) => rel(f).replace(/\/(layout|page)\.tsx$/, ""));

    // Positive control: the scan finds the routes it is meant to guard.
    expect(noindexDirs).toEqual(
      expect.arrayContaining(["app/login", "app/portal", "app/contractors"]),
    );

    for (const file of Object.keys(ALLOWED)) {
      for (const dir of noindexDirs) {
        expect(
          file.startsWith(`${dir}/`),
          `${file} emits structured data under noindex route ${dir}`,
        ).toBe(false);
      }
    }
  });

  it("emits FAQPage only from the public FAQ page", () => {
    const jsonLd = readFileSync(
      join(repoRoot, "components/seo/JsonLd.tsx"),
      "utf8",
    );
    expect(jsonLd).toMatch(/FaqPageSchema/);
    const callers = ["app", "components", "lib"]
      .flatMap((d) => walk(join(repoRoot, d)))
      .filter((f) => /FaqPageSchema/.test(readFileSync(f, "utf8")))
      .map(rel)
      .sort();
    expect(callers).toEqual([
      "app/faq/page.tsx",
      "components/seo/JsonLd.tsx",
    ]);
  });
});
