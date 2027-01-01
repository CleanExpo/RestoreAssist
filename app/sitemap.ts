import { MetadataRoute } from "next";
import { getAllArticles } from "@/lib/blog/articles";
import { getAllResources } from "@/lib/resources";
import { loadAllArticles } from "@/lib/help/load-article";
import { prisma } from "@/lib/prisma";

/**
 * Regenerate hourly. This file is a cached Route Handler by default, so
 * without this a newly published article or a contractor who just became
 * publicly visible would not appear in the sitemap until the next deploy —
 * and this project does not deploy on a schedule.
 */
export const revalidate = 3600;

/**
 * Google accepts at most 50,000 URLs per sitemap. The contractor directory is
 * the only unbounded source here, so it carries the cap: an unbounded
 * `findMany` would eventually both break the sitemap and hammer the database
 * on every regeneration. Truncation is logged rather than silent.
 */
const MAX_CONTRACTOR_URLS = 10_000;

type Entry = MetadataRoute.Sitemap[number];

/**
 * Marketing and legal pages, which are enumerated by hand because they have no
 * data source.
 *
 * Every route here must be indexable. `/login` used to be listed while
 * `app/login/layout.tsx` declares `robots: { index: false }`, so the sitemap
 * was asking Google to index a page the page itself refused — the two must
 * agree, and the page wins. `/setup` and `/landing/*` are absent for the same
 * reason. Transactional routes (`/billing/*`, `/forgot-password`,
 * `/onboarding/*`, `/portal/login`) are absent because they are steps in a
 * flow, not destinations.
 *
 * Also absent, each because a crawler never reaches a page there:
 *   - `/compliance`  the proxy sends it to /login (LOGIN_GATE_PREFIXES in
 *                    proxy.ts), so it answers 307, not 200.
 *   - `/start` and `/trial` redirect to /signup, so the sitemap lists
 *                    /signup (the page that answers) and not the aliases.
 *   - `/contractors` the directory is filled in by the browser after load, so
 *                    the HTML a crawler gets is a heading and a search box,
 *                    and nothing on the marketing site links to it. It serves
 *                    noindex (app/contractors/page.tsx). The individual
 *                    profiles, which contractors opt in to, stay listed below.
 *
 * `/signup` stays: it is the conversion page, it declares index:true and its
 * own canonical on purpose (RA-8542), and the sitemap must agree with the page.
 *
 * `lastModified` is a statement of fact, so a page with no dated source has
 * none. The listing pages take the newest date of what they list; the rest are
 * left undated rather than stamped with the time the sitemap was generated,
 * which made every page look edited at every regeneration.
 */
const STATIC_ROUTES: {
  path: string;
  changeFrequency: Entry["changeFrequency"];
  priority: number;
}[] = [
  { path: "", changeFrequency: "weekly", priority: 1 },
  { path: "/features", changeFrequency: "monthly", priority: 0.9 },
  { path: "/pricing", changeFrequency: "monthly", priority: 0.9 },
  { path: "/solutions", changeFrequency: "monthly", priority: 0.9 },
  { path: "/how-it-works", changeFrequency: "monthly", priority: 0.8 },
  { path: "/report-check", changeFrequency: "monthly", priority: 0.8 },
  { path: "/about", changeFrequency: "monthly", priority: 0.7 },
  { path: "/faq", changeFrequency: "monthly", priority: 0.7 },
  { path: "/mcp", changeFrequency: "monthly", priority: 0.6 },
  { path: "/contact", changeFrequency: "monthly", priority: 0.7 },
  { path: "/blog", changeFrequency: "weekly", priority: 0.8 },
  { path: "/resources", changeFrequency: "weekly", priority: 0.7 },
  { path: "/compliance-library", changeFrequency: "monthly", priority: 0.7 },
  { path: "/help", changeFrequency: "monthly", priority: 0.6 },
  { path: "/support", changeFrequency: "monthly", priority: 0.6 },
  { path: "/privacy", changeFrequency: "yearly", priority: 0.3 },
  { path: "/terms", changeFrequency: "yearly", priority: 0.3 },
  { path: "/signup", changeFrequency: "yearly", priority: 0.5 },
];

/**
 * Run one content source. A source that throws contributes nothing rather than
 * taking the whole sitemap down with it: a partial sitemap still lets search
 * engines crawl everything else, while a thrown error yields no sitemap at all.
 */
async function collect(
  label: string,
  load: () => Promise<Entry[]>,
): Promise<Entry[]> {
  try {
    return await load();
  } catch (error) {
    console.error(
      `[sitemap] ${label} source failed, omitting its URLs:`,
      error,
    );
    return [];
  }
}

/**
 * Parse a source's date. An unusable value yields no date at all: inventing
 * "now" would claim the page changed when nobody knows that it did.
 */
function lastModified(value: string | Date | undefined): Date | undefined {
  if (value instanceof Date) {
    return Number.isNaN(value.getTime()) ? undefined : value;
  }
  if (!value) return undefined;
  const parsed = new Date(value);
  return Number.isNaN(parsed.getTime()) ? undefined : parsed;
}

/** The newest date among a listing's entries, or undefined when none is dated. */
function newest(entries: Entry[]): Date | undefined {
  const times = entries.flatMap((entry) =>
    entry.lastModified instanceof Date ? [entry.lastModified.getTime()] : [],
  );
  return times.length > 0 ? new Date(Math.max(...times)) : undefined;
}

/**
 * Static pages that list a content source take that source's newest date.
 * /resources is not here: it shows fixed links, not the uploaded resources,
 * so their dates say nothing about when that page changed.
 */
const LISTING_PAGES = {
  "/blog": "blog",
  "/help": "help",
} as const;

export default async function sitemap(): Promise<MetadataRoute.Sitemap> {
  const baseUrl = process.env.NEXTAUTH_URL || "https://restoreassist.app";

  const [blog, resources, help, contractors] = await Promise.all([
    collect("blog", async () =>
      // getAllArticles() includes unpublished drafts, which have no route --
      // listing them would put 404s in the sitemap. Only `published` articles
      // get static params, so only they belong here.
      getAllArticles()
        .filter((article) => article.published)
        .map((article) => ({
          url: `${baseUrl}/blog/${article.slug}`,
          lastModified: lastModified(article.isoDate),
          changeFrequency: "monthly" as const,
          priority: 0.6,
        })),
    ),

    collect("resources", async () =>
      (await getAllResources()).map((resource) => ({
        url: `${baseUrl}/resources/${resource.slug}`,
        lastModified: lastModified(resource.uploadDate),
        changeFrequency: "monthly" as const,
        priority: 0.6,
      })),
    ),

    collect("help", async () =>
      // loadAllArticles() already excludes the `_fixtures` category outside
      // test mode, so test fixtures cannot leak into the published sitemap.
      (await loadAllArticles()).map(({ frontmatter }) => ({
        url: `${baseUrl}/help/${frontmatter.category}/${frontmatter.slug}`,
        lastModified: lastModified(frontmatter.updatedAt),
        changeFrequency: "monthly" as const,
        priority: 0.5,
      })),
    ),

    collect("contractors", async () => {
      // Mirrors the public /api/contractors filter: only profiles the
      // contractor has chosen to make publicly visible.
      const profiles = await prisma.contractorProfile.findMany({
        where: { isPubliclyVisible: true },
        select: { slug: true, updatedAt: true },
        orderBy: { updatedAt: "desc" },
        take: MAX_CONTRACTOR_URLS,
      });
      if (profiles.length === MAX_CONTRACTOR_URLS) {
        console.warn(
          `[sitemap] contractor URLs capped at ${MAX_CONTRACTOR_URLS}; ` +
            "older profiles are omitted and the directory needs splitting " +
            "across multiple sitemaps via generateSitemaps().",
        );
      }
      return profiles.map((profile) => ({
        url: `${baseUrl}/contractors/${profile.slug}`,
        lastModified: profile.updatedAt,
        changeFrequency: "weekly" as const,
        priority: 0.6,
      }));
    }),
  ]);

  const listed = { blog, help };
  const staticEntries: Entry[] = STATIC_ROUTES.map((route) => {
    const source =
      route.path in LISTING_PAGES
        ? listed[LISTING_PAGES[route.path as keyof typeof LISTING_PAGES]]
        : undefined;
    const date = source ? newest(source) : undefined;
    return {
      url: `${baseUrl}${route.path}`,
      ...(date ? { lastModified: date } : {}),
      changeFrequency: route.changeFrequency,
      priority: route.priority,
    };
  });

  return [...staticEntries, ...blog, ...resources, ...help, ...contractors];
}
