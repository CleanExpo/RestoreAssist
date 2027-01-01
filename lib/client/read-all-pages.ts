import { apiErrorMessage } from "@/lib/api-error-message";

/** A page that couldn't be read, with the answer's status. 0 is another reason. */
export class PageFailedError extends Error {
  constructor(
    message: string,
    readonly status = 0,
  ) {
    super(message);
  }
}

/**
 * Every page of a list, each answer as it came. A list that could be missing
 * some is never taken for a whole one: an answer that says there is more and not
 * where it starts, or that leads back to a page already read, is an error.
 *
 * Null once `wanted` says that nobody is waiting for it any more.
 */
export async function readAllPages<Page extends { next?: string | null; truncated?: boolean }>(
  url: string,
  isPage: (body: any) => body is Page,
  failed: string,
  wanted: () => boolean = () => true,
): Promise<Page[] | null> {
  const pages: Page[] = [];
  const read = new Set<string>();
  for (let after: string | null = null; ; ) {
    const res: Response = await fetch(
      after === null ? url : `${url}${url.includes("?") ? "&" : "?"}after=${encodeURIComponent(after)}`,
    );
    const body: unknown = await res.json().catch(() => null);
    if (!wanted()) return null;
    if (!res.ok || !isPage(body)) throw new PageFailedError(apiErrorMessage(body) ?? failed, res.status);
    pages.push(body);
    if (body.next === null || (body.next === undefined && !body.truncated)) return pages;
    if (!body.next || read.has(body.next)) {
      throw new PageFailedError("Not all of them could be loaded. Reload the page and try again.");
    }
    read.add(body.next);
    after = body.next;
  }
}
