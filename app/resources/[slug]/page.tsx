import { Metadata } from "next";
import { notFound } from "next/navigation";
import Link from "next/link";
import {
  getAllResources,
  getResourceBySlug,
  getResourceSeoTitle,
} from "@/lib/resources";
import { getRelatedGuides } from "@/lib/resource-topics";
import { ResourceBody } from "@/components/resources/ResourceBody";
import { MarketingShell } from "@/components/landing/home";
import { CONTAINER } from "@/components/landing/home/motion";
import { OG_SHARE_IMAGE, OG_SHARE_PATH } from "@/lib/og/constants";
import { ArticleSchema, BreadcrumbSchema } from "@/components/seo/JsonLd";

const CTA =
  "inline-flex min-h-11 items-center justify-center gap-2 rounded-xl bg-brand-navy px-7 py-3.5 text-[15px] font-semibold tracking-tight text-white shadow-[0_1px_2px_rgba(11,31,58,0.1)] transition-colors hover:bg-brand-navy-hover";

export async function generateStaticParams() {
  const resources = await getAllResources();
  return resources.map((r) => ({ slug: r.slug }));
}

export async function generateMetadata({
  params,
}: {
  params: Promise<{ slug: string }>;
}): Promise<Metadata> {
  const { slug } = await params;
  const resource = await getResourceBySlug(slug);
  if (!resource) return {};
  // Every article currently ships a placehold.co thumbnail. Advertising one as the
  // social preview is worse than having none, so omit the image until a real asset lands.
  const shareImage = resource.thumbnailUrl?.[2];
  const hasRealShareImage = Boolean(
    shareImage && !shareImage.includes("placehold.co"),
  );

  return {
    title: `${getResourceSeoTitle(resource)} | RestoreAssist`,
    description: resource.description,
    keywords: resource.keywords,
    openGraph: {
      title: resource.title,
      description: resource.description,
      images: [
        hasRealShareImage ? { url: shareImage as string } : OG_SHARE_IMAGE,
      ],
      type: "article",
      publishedTime: resource.uploadDate,
      ...(resource.updatedDate ? { modifiedTime: resource.updatedDate } : {}),
    },
    alternates: { canonical: `/resources/${resource.slug}` },
  };
}

export default async function ResourceArticlePage({
  params,
}: {
  params: Promise<{ slug: string }>;
}) {
  const { slug } = await params;
  const resource = await getResourceBySlug(slug);
  if (!resource) notFound();

  const related = getRelatedGuides(resource.slug);

  return (
    <MarketingShell>
      <BreadcrumbSchema
        items={[
          { name: "Home", path: "" },
          { name: "Resources", path: "/resources" },
          { name: resource.title, path: `/resources/${resource.slug}` },
        ]}
      />
      <ArticleSchema
        title={resource.title}
        description={resource.description}
        path={`/resources/${resource.slug}`}
        datePublished={resource.uploadDate}
        dateModified={resource.updatedDate}
        authorName={resource.author}
        imagePath={OG_SHARE_PATH}
      />
      <div className="border-b border-slate-200/90 bg-white">
        <div className={`${CONTAINER} py-10 sm:py-14`}>
          <nav className="flex min-w-0 text-sm text-slate-500">
            <Link
              href="/resources"
              className="transition-colors hover:text-brand-navy"
            >
              Resources
            </Link>
            <span className="mx-2 opacity-40">/</span>
            <span className="min-w-0 truncate text-brand-navy">{resource.title}</span>
          </nav>

          <article className="mt-8">
            <h1 className="font-[family-name:var(--font-landing-display)] text-3xl font-semibold leading-tight tracking-tight text-brand-navy sm:text-4xl">
              {resource.title}
            </h1>

            <div className="mt-4 flex flex-wrap items-center gap-3 text-sm text-slate-500">
              <span>
                {resource.updatedDate ? "Updated " : ""}
                {new Date(resource.updatedDate ?? resource.uploadDate).toLocaleDateString("en-AU", {
                  day: "numeric",
                  month: "long",
                  year: "numeric",
                })}
              </span>
              <span className="opacity-40">·</span>
              <span>{resource.author}</span>
            </div>

            <ResourceBody resource={resource} />

            {related.length > 0 ? (
              <nav aria-labelledby="related-guides" className="mt-12">
                <h2
                  id="related-guides"
                  className="font-[family-name:var(--font-landing-display)] text-xl font-semibold tracking-tight text-brand-navy"
                >
                  Related guides
                </h2>
                <ul className="mt-3 grid gap-x-8 sm:grid-cols-2">
                  {related.map((guide) => (
                    <li key={guide.slug}>
                      <Link
                        href={`/resources/${guide.slug}`}
                        className="flex min-h-11 items-center py-2 text-slate-600 underline decoration-slate-300 underline-offset-4 transition-colors hover:text-brand-navy"
                      >
                        {guide.label}
                      </Link>
                    </li>
                  ))}
                </ul>
              </nav>
            ) : null}

            <div className="mt-16 rounded-2xl border border-slate-200/90 bg-[#F3F5F7] p-8 text-center sm:p-10">
              <h3 className="font-[family-name:var(--font-landing-display)] text-xl font-semibold text-brand-navy">
                Restore smarter with RestoreAssist
              </h3>
              <p className="mx-auto mt-3 max-w-lg text-[15px] leading-relaxed text-slate-600">
                Inspections aligned to IICRC S500, automated scope generation, and
                drying validation in one platform.
              </p>
              <Link href="/signup" className={`${CTA} mt-6`}>
                Start Free Trial
              </Link>
            </div>
          </article>
        </div>
      </div>
    </MarketingShell>
  );
}
