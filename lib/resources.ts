import fs from "fs";
import path from "path";

export interface ResourceTable {
  caption: string;
  columns: string[];
  rows: string[][];
}

export interface ResourceArticle {
  slug: string;
  title: string;
  /** Browser and search title, without the site name. See getResourceSeoTitle(). */
  seoTitle?: string;
  uploadDate: string; // ISO 8601 with AEST timezone
  /** Set when the text itself was revised. Same format as uploadDate. */
  updatedDate?: string;
  duration: string; // ISO 8601 duration e.g. "PT14M22S"
  embedUrl: string; // https://www.youtube.com/embed/VIDEO_ID
  thumbnailUrl: string[]; // [1x1, 4x3, 16x9]
  description: string;
  keywords: string[];
  author: string; // "Phill McGurk | RestoreAssist"
  transcript: string; // Full article body in markdown
  /** Shown where the transcript has a line reading {{table:1}}, {{table:2}}... */
  tables?: ResourceTable[];
  /** Where the article's facts come from, listed at its foot. */
  sources?: { label: string; url: string }[];
}

/**
 * The page title. Headings run to 90 characters or more, which search results
 * cut short, so an article without its own seoTitle uses the part before the
 * dash. The page adds the site name.
 */
export function getResourceSeoTitle(
  resource: Pick<ResourceArticle, "title" | "seoTitle">,
): string {
  return resource.seoTitle ?? resource.title.split(" — ")[0];
}

const CONTENT_DIR = path.join(process.cwd(), "data", "content", "resources");

export async function getAllResources(): Promise<ResourceArticle[]> {
  // Guard: if the directory doesn't exist return empty array
  if (!fs.existsSync(CONTENT_DIR)) {
    return [];
  }

  const files = fs.readdirSync(CONTENT_DIR).filter((f) => f.endsWith(".json"));

  const resources = files.map((file) => {
    const raw = fs.readFileSync(path.join(CONTENT_DIR, file), "utf-8");
    const data = JSON.parse(raw) as ResourceArticle & { youtubeId?: string };
    // Derive embedUrl from youtubeId if not already present
    if (!data.embedUrl && data.youtubeId) {
      data.embedUrl = `https://www.youtube.com/embed/${data.youtubeId}`;
    } else if (!data.embedUrl) {
      data.embedUrl = "";
    }
    return data as ResourceArticle;
  });

  // Sort newest first by uploadDate
  return resources.sort(
    (a, b) =>
      new Date(b.uploadDate).getTime() - new Date(a.uploadDate).getTime(),
  );
}

export async function getResourceBySlug(
  slug: string,
): Promise<ResourceArticle | null> {
  const resources = await getAllResources();
  return resources.find((r) => r.slug === slug) ?? null;
}
