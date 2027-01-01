import type { Metadata } from "next";
import { notFound } from "next/navigation";
import { loadArticle, resolveRelatedArticles } from "@/lib/help/load-article";
import { HelpRelatedArticles } from "@/components/help/HelpRelatedArticles";
import {
  HELP_CATEGORIES,
  HELP_CATEGORY_LABELS,
  type HelpCategory,
} from "@/lib/help/types";
import Screenshot from "@/components/help/Screenshot";
import { isPublishedHelpScreenshot } from "@/lib/help/published-screenshots";
import { VideoExplainer } from "@/components/setup/VideoExplainer";
import { OG_SHARE_IMAGE } from "@/lib/og/constants";
import Link from "next/link";
import { MDXRemote } from "next-mdx-remote/rsc";

export const dynamic = "force-static";
export const revalidate = 3600;

function isCategory(input: string): input is HelpCategory {
  return (HELP_CATEGORIES as readonly string[]).includes(input);
}

type ArticleParams = Promise<{ category: string; slug: string }>;

/** The article this address shows the public, or a 404. */
async function publicArticle(params: ArticleParams) {
  const { category, slug } = await params;
  if (!isCategory(category)) notFound();

  const article = await loadArticle(category, slug);
  if (!article) notFound();

  // Articles with audience excluding "client" + "tradie"/"admin" only show on authed surface — 404 here
  const { audience } = article.frontmatter;
  if (
    !audience.includes("client") &&
    audience.every((a) => a !== "tradie" && a !== "admin")
  ) {
    notFound();
  }

  return { ...article, category, path: `/help/${category}/${slug}` };
}

/**
 * Each article names its own address, title and description. Without this it
 * inherits the ones in app/help/layout.tsx, which tells search engines that
 * every article is a copy of /help (RA-9221).
 */
export async function generateMetadata({
  params,
}: {
  params: ArticleParams;
}): Promise<Metadata> {
  const { frontmatter, path } = await publicArticle(params);
  const { title, metaDescription, updatedAt } = frontmatter;

  return {
    title: `${title} | RestoreAssist`,
    description: metaDescription,
    openGraph: {
      title,
      description: metaDescription,
      type: "article",
      modifiedTime: updatedAt,
      images: [OG_SHARE_IMAGE],
    },
    alternates: { canonical: path },
  };
}

export default async function PublicArticlePage({
  params,
}: {
  params: ArticleParams;
}) {
  const { frontmatter, body, category } = await publicArticle(params);
  const related = await resolveRelatedArticles(frontmatter.relatedSlugs);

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
