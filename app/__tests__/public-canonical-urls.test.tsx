import { describe, it, expect, vi, beforeAll, afterAll } from "vitest";
import type { Metadata } from "next";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join, relative, sep } from "node:path";
import { pathToFileURL } from "node:url";

/**
 * RA-8542: the root layout used to declare canonical "/". A page that defines
 * no canonical of its own inherited it, which told search engines the page
 * duplicates the home page. Each indexable page below must declare its own, and
 * the root must declare none, so the inheritance cannot happen at all (07/12/2026:
 * /login, /sign, /capture, /invite and /portal were still canonicalised to the
 * home page that way).
 */
vi.mock("next/headers", () => ({ headers: async () => new Headers() }));
// The pages import next/font; only their exported metadata is under test.
vi.mock("next/font/local", () => ({ default: () => ({ className: "", variable: "" }) }));
vi.mock("next/font/google", () => ({ default: () => ({ className: "", variable: "" }) }));
// The sitemap lists contractor profiles from the database; none are needed here.
vi.mock("@/lib/prisma", () => ({
  prisma: { contractorProfile: { findMany: async () => [] } },
}));

const ROUTES = [
  { route: "signup", file: "layout.tsx" },
  { route: "privacy", file: "page.tsx" },
  { route: "terms", file: "page.tsx" },
  { route: "support", file: "page.tsx" },
  { route: "status", file: "page.tsx" },
  { route: "contractors", file: "page.tsx" },
] as const;

describe("indexable public pages declare their own canonical URL", () => {
  for (const { route, file } of ROUTES) {
    it(`/${route} canonicalises to itself, not the home page`, async () => {
      const path = join(process.cwd(), "app", route, file);
      expect(existsSync(path), `app/${route}/${file} exists`).toBe(true);
      const mod = await import(pathToFileURL(path).href);
      const alternates = mod.metadata?.alternates as
        | { canonical?: string }
        | undefined;
      expect(alternates?.canonical).toBe(`/${route}`);
    });
  }
});

describe("no route inherits a canonical it did not choose", () => {
  const appDir = join(process.cwd(), "app");

  it("the root layout declares no alternates at all", () => {
    const root = readFileSync(join(appDir, "layout.tsx"), "utf8");
    expect(root).not.toMatch(/alternates\s*:/);
  });

  it("a noindex route declares no canonical, or its own", () => {
    const noindex: { route: string; source: string }[] = [];
    const walk = (dir: string) => {
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        if (!entry.isDirectory()) continue;
        if (entry.name === "__tests__" || entry.name === "node_modules")
          continue;
        const full = join(dir, entry.name);
        for (const base of ["layout.tsx", "page.tsx"]) {
          const file = join(full, base);
          if (!existsSync(file)) continue;
          const source = readFileSync(file, "utf8");
          if (/index:\s*false/.test(source)) {
            noindex.push({
              route: "/" + relative(appDir, full).split(sep).join("/"),
              source,
            });
          }
        }
        walk(full);
      }
    };
    walk(appDir);

    // Positive controls: the scan sees the routes it is meant to guard.
    const routes = noindex.map((n) => n.route);
    for (const expected of ["/login", "/portal", "/sign/[token]", "/capture/[token]", "/invite/[token]", "/landing/claim-folio"]) {
      expect(routes).toContain(expected);
    }

    for (const { route, source } of noindex) {
      const match = source.match(/canonical\s*:\s*["'`]([^"'`]*)["'`]/);
      if (!match) continue;
      expect(
        match[1],
        `${route} is noindex but canonicalises to ${match[1]}`,
      ).toBe(route);
    }
  });

  it("no page inherits the canonical of a section above it (RA-9221)", () => {
    const declares = (file: string) =>
      existsSync(file) &&
      /canonical\s*:/.test(
        readFileSync(file, "utf8").replace(/^\s*\/\/.*$/gm, ""),
      );
    const routeOf = (dir: string) =>
      "/" + relative(appDir, dir).split(sep).join("/");
    const underASection: string[] = [];
    const inherited: string[] = [];

    const walk = (dir: string, section: string | null) => {
      const layoutDeclares = declares(join(dir, "layout.tsx"));
      if (section && existsSync(join(dir, "page.tsx"))) {
        underASection.push(routeOf(dir));
        if (!layoutDeclares && !declares(join(dir, "page.tsx"))) {
          inherited.push(`${routeOf(dir)} inherits from ${section}`);
        }
      }
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        if (!entry.isDirectory() || entry.name === "__tests__") continue;
        walk(join(dir, entry.name), layoutDeclares ? routeOf(dir) : section);
      }
    };
    walk(appDir, null);

    // Positive controls: the scan sees pages that sit under a section layout.
    expect(underASection).toContain("/blog/[slug]");
    expect(underASection).toContain("/help/[category]/[slug]");
    expect(inherited).toEqual([]);
  });
});

/**
 * RA-9221: app/help/layout.tsx declares canonical "/help" with the section's
 * title and description, and the article page declared nothing. All eight
 * articles told search engines they were copies of /help while the sitemap
 * listed them as separate pages.
 */
describe("help articles listed in the sitemap", () => {
  const contentRoot = join(process.cwd(), "data/content/help");
  type ArticlePage = {
    generateMetadata?: (props: {
      params: Promise<{ category: string; slug: string }>;
    }) => Promise<Metadata>;
  };
  let page: ArticlePage;
  let helpCanonical: unknown;
  let listed: string[] = [];
  let articles: { path: string; metadata: Metadata; body: string }[] = [];

  beforeAll(async () => {
    // Outside test mode the loader leaves out the `_fixtures` article.
    vi.stubEnv("NODE_ENV", "production");
    vi.stubEnv("NEXTAUTH_URL", "https://restoreassist.app");
    const { default: sitemap } = await import("../sitemap");
    const layout: { metadata: Metadata } = await import("../help/layout");
    page = await import("../help/[category]/[slug]/page");

    helpCanonical = layout.metadata.alternates?.canonical;
    listed = (await sitemap())
      .map((entry) => new URL(entry.url).pathname)
      .filter((path) => path === "/help" || path.startsWith("/help/"));
    articles = await Promise.all(
      listed
        .filter((path) => path !== "/help")
        .map(async (path) => {
          const [, , category, slug] = path.split("/");
          const own = await page.generateMetadata?.({
            params: Promise.resolve({ category, slug }),
          });
          return {
            path,
            // What Next.js serves: the page's value, else the section layout's.
            metadata: { ...layout.metadata, ...own },
            body: readFileSync(
              join(contentRoot, category, `${slug}.mdx`),
              "utf8",
            ).replace(/^---\n[\s\S]*?\n---\n/, ""),
          };
        }),
    );
  }, 60_000);
  afterAll(() => {
    vi.unstubAllEnvs();
  });

  it("are /help and every published article file", () => {
    const published = readdirSync(contentRoot, { withFileTypes: true })
      .filter((dir) => dir.isDirectory() && dir.name !== "_fixtures")
      .flatMap((dir) =>
        readdirSync(join(contentRoot, dir.name))
          .filter((file) => file.endsWith(".mdx"))
          .filter((file) =>
            /^status: "published"$/m.test(
              readFileSync(join(contentRoot, dir.name, file), "utf8"),
            ),
          )
          .map((file) => `/help/${dir.name}/${file.replace(/\.mdx$/, "")}`),
      );
    expect(published.length).toBeGreaterThanOrEqual(8);
    expect([...listed].sort()).toEqual(["/help", ...published].sort());
  });

  it("each equal the canonical of the page they point to", () => {
    expect(helpCanonical).toBe("/help");
    expect(articles.map((a) => a.metadata.alternates?.canonical)).toEqual(
      articles.map((a) => a.path),
    );
  });

  it("each have their own title, description and share title", () => {
    for (const read of [
      (m: Metadata) => m.title,
      (m: Metadata) => m.description,
      (m: Metadata) => m.openGraph?.title,
      (m: Metadata) => m.openGraph?.description,
    ]) {
      const values = articles.map((a) => JSON.stringify(read(a.metadata)));
      expect(new Set(values).size, values.join("\n")).toBe(articles.length);
    }
  });

  it("describe an article in words already published in it, naming no standard", () => {
    for (const { path, metadata, body } of articles) {
      const text = body.replace(/[*`]/g, "").replace(/\s+/g, " ");
      const { description } = metadata;
      expect(text, `${path}: description is not in the article`).toContain(
        description,
      );
      // Founder order RA-8844: no IICRC name or designation is added to
      // anything customers see, page metadata included.
      expect(description, path).not.toMatch(/IICRC|\bS\d{3}\b/);
      expect(description?.length, path).toBeLessThanOrEqual(160);
    }
  });

  it("answer 404 for an address with no article", async () => {
    expect(page.generateMetadata).toBeDefined();
    for (const [category, slug] of [
      ["billing", "no-such-article"],
      ["no-such-category", "first-inspection"],
    ]) {
      await expect(
        page.generateMetadata!({ params: Promise.resolve({ category, slug }) }),
      ).rejects.toThrow("NEXT_HTTP_ERROR_FALLBACK;404");
    }
  });
});
