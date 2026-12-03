import type { Metadata } from "next";
import { notFound } from "next/navigation";
import { loadArticle, resolveRelatedArticles } from "@/lib/help/load-article";
import { HelpRelatedArticles } from "@/components/help/HelpRelatedArticles";
import {
  HELP_CATEGORIES,
  HELP_CATEGORY_LABELS,
  type HelpCategory,
  type HelpFrontmatter,
} from "@/lib/help/types";
import { BRAND } from "@/lib/brand";
import { OG_SHARE_IMAGE } from "@/lib/og/constants";
import Screenshot from "@/components/help/Screenshot";
import { isPublishedHelpScreenshot } from "@/lib/help/published-screenshots";
import { VideoExplainer } from "@/components/setup/VideoExplainer";
import Link from "next/link";
import { MDXRemote } from "next-mdx-remote/rsc";

export const dynamic = "force-static";
export const revalidate = 3600;

function isCategory(input: string): input is HelpCategory {
  return (HELP_CATEGORIES as readonly string[]).includes(input);
}

// Articles with audience excluding "client" + "tradie"/"admin" only show on
// the authed surface, so this public page 404s them. One rule for the page and
// its metadata.
function isPublicArticle(frontmatter: HelpFrontmatter): boolean {
  return (
    frontmatter.audience.includes("client") ||
    frontmatter.audience.some((a) => a === "tradie" || a === "admin")
  );
}

/** Search engines cut descriptions at about 160 characters. */
const DESCRIPTION_MAX = 155;

function trimAtWord(text: string, max: number): string {
  const clean = text.replace(/\s+/g, " ").trim();
  if (clean.length <= max) return clean;
  const room = clean.slice(0, max - 3);
  const lastSpace = room.lastIndexOf(" ");
  const cut = (lastSpace > 0 ? room.slice(0, lastSpace) : room).replace(
    /[\s,;:.+\-]+$/,
    "",
  );
  return `${cut}...`;
}

type Params = { params: Promise<{ category: string; slug: string }> };

export async function generateMetadata({ params }: Params): Promise<Metadata> {
  const { category, slug } = await params;
  if (!isCategory(category)) return {};
  const article = await loadArticle(category, slug);
  if (!article || !isPublicArticle(article.frontmatter)) return {};

  const { title, aiSummary } = article.frontmatter;
  const path = `/help/${category}/${slug}`;
  const description = trimAtWord(aiSummary, DESCRIPTION_MAX);
  // The root template appends "| RestoreAssist"; a title that already names
  // the brand is used as-is so the brand appears once.
  const pageTitle: Metadata["title"] = title.includes(BRAND.name)
    ? { absolute: title }
    : title;
  const shareTitle = title.includes(BRAND.name)
    ? title
    : `${title} | ${BRAND.name}`;

  return {
    title: pageTitle,
    description,
    alternates: { canonical: path },
    openGraph: {
      title: shareTitle,
      description,
      url: path,
      type: "article",
      images: [OG_SHARE_IMAGE],
    },
  };
}

export default async function PublicArticlePage({ params }: Params) {
  const { category, slug } = await params;
  if (!isCategory(category)) notFound();

  const article = await loadArticle(category, slug);
  if (!article) notFound();

  const { frontmatter, body } = article;
  const related = await resolveRelatedArticles(frontmatter.relatedSlugs);

  if (!isPublicArticle(frontmatter)) {
    notFound();
  }

  return (
    <div className="container mx-auto max-w-3xl p-6">
      <nav className="mb-4 text-sm text-slate-500">
        <Link href="/help" className="text-brand-harbour hover:underline">
          Help
        </Link>
        <span className="mx-2">/</span>
        <span className="text-slate-800">{HELP_CATEGORY_LABELS[category]}</span>
      </nav>

      <h1 className="text-3xl md:text-4xl font-semibold text-brand-navy leading-tight">
        {frontmatter.title}
      </h1>

      <div className="mt-4 flex items-center gap-3 text-sm text-slate-600">
        <span>{frontmatter.readTimeMin} min read</span>
      </div>

      {frontmatter.heroImage &&
        isPublishedHelpScreenshot(frontmatter.heroImage) && (
          <div data-testid="help-hero-figure">
            <Screenshot
              src={frontmatter.heroImage}
              alt={`Hero image for ${frontmatter.title}`}
            />
          </div>
        )}

      <article className="prose prose-slate mt-8 max-w-none">
        <MDXRemote source={body} components={{ Screenshot, VideoExplainer }} />
      </article>

      <HelpRelatedArticles articles={related} basePath="/help" tone="public" />
    </div>
  );
}
