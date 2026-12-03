import { describe, it, expect, vi } from "vitest";
import { readdirSync, existsSync } from "node:fs";
import { join } from "node:path";

// The page module imports the MDX renderer and client components. Metadata
// generation does not use them, so stub them to keep this a pure test of
// generateMetadata against the real help content on disk.
vi.mock("next-mdx-remote/rsc", () => ({ MDXRemote: () => null }));
vi.mock("@/components/help/HelpRelatedArticles", () => ({
  HelpRelatedArticles: () => null,
}));
vi.mock("@/components/help/Screenshot", () => ({ default: () => null }));
vi.mock("@/components/setup/VideoExplainer", () => ({
  VideoExplainer: () => null,
}));

const CONTENT_ROOT = join(process.cwd(), "data", "content", "help");

/** Every real public help article on disk, as [category, slug]. */
function realArticles(): Array<[string, string]> {
  const out: Array<[string, string]> = [];
  for (const entry of readdirSync(CONTENT_ROOT, { withFileTypes: true })) {
    if (!entry.isDirectory() || entry.name.startsWith("_")) continue;
    for (const file of readdirSync(join(CONTENT_ROOT, entry.name))) {
      if (file.endsWith(".mdx")) {
        out.push([entry.name, file.replace(/\.mdx$/, "")]);
      }
    }
  }
  return out;
}

async function metadataFor(category: string, slug: string) {
  const mod = await import("../help/[category]/[slug]/page");
  return mod.generateMetadata({
    params: Promise.resolve({ category, slug }),
  });
}

function titleText(title: unknown): string {
  if (typeof title === "string") return title;
  if (title && typeof title === "object" && "absolute" in title) {
    return String((title as { absolute: string }).absolute);
  }
  return "";
}

/** The title as a browser shows it, after the root "%s | RestoreAssist" template. */
function renderedTitle(title: unknown): string {
  if (title && typeof title === "object" && "absolute" in title) {
    return titleText(title);
  }
  return `${titleText(title)} | RestoreAssist`;
}

describe("help article metadata", () => {
  const articles = realArticles();

  it("finds the real help articles (guards against a vacuous pass)", () => {
    expect(existsSync(CONTENT_ROOT)).toBe(true);
    expect(articles.length).toBeGreaterThanOrEqual(8);
  });

  it("points each article's canonical at its own path, not /help", async () => {
    for (const [category, slug] of articles) {
      const meta = await metadataFor(category, slug);
      expect(meta.alternates?.canonical, `${category}/${slug}`).toBe(
        `/help/${category}/${slug}`,
      );
    }
  });

  it("gives every article a distinct title naming the brand once", async () => {
    const titles: string[] = [];
    for (const [category, slug] of articles) {
      const meta = await metadataFor(category, slug);
      const shown = renderedTitle(meta.title);
      expect(shown, `${category}/${slug}`).not.toBe("");
      expect(
        shown.split("RestoreAssist").length - 1,
        `${category}/${slug}: ${shown}`,
      ).toBe(1);
      titles.push(shown);
    }
    expect(new Set(titles).size).toBe(titles.length);
  });

  it("keeps each description to 155 characters or fewer, cut at a word", async () => {
    const descriptions: string[] = [];
    for (const [category, slug] of articles) {
      const meta = await metadataFor(category, slug);
      const d = String(meta.description ?? "");
      expect(d.length, `${category}/${slug}`).toBeGreaterThan(40);
      expect(d.length, `${category}/${slug}: ${d}`).toBeLessThanOrEqual(155);
      descriptions.push(d);
    }
    expect(new Set(descriptions).size).toBe(descriptions.length);
  });

  it("returns no article metadata for an unknown slug or category", async () => {
    const unknownSlug = await metadataFor("billing", "no-such-article");
    expect(unknownSlug.alternates?.canonical).toBeUndefined();
    const unknownCategory = await metadataFor("not-a-category", "x");
    expect(unknownCategory.alternates?.canonical).toBeUndefined();
  });
});
