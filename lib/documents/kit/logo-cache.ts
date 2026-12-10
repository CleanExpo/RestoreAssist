/**
 * RestoreAssist document kit: a per-batch logo cache (RA-9032).
 *
 * A batch (a 25-report ZIP, a close package) creates one cache, passes it to
 * every render in the batch, then drops it. Each logo URL is fetched once per
 * cache, including when renders run in parallel: the first call's promise is
 * shared. A failed fetch is also shared, so one slow host costs one timeout per
 * batch rather than one per document, and every document in the batch reports
 * the same outcome.
 *
 * The cache lives only as long as the object the caller holds: there is no
 * module-level store, so one request, organisation or batch never sees
 * another's result. Renders without a cache keep calling `loadAndEmbedLogo`
 * exactly as in phase 0; `logo.ts` is unchanged.
 */

import type { PDFDocument, PDFImage } from "pdf-lib";
import { embedLogo, loadLogo, type LoadLogoOptions, type LogoOutcome, type LogoResult } from "./logo";

/** A load through the cache. `none` means there was no logo URL to load. */
export type CachedLogo = { outcome: "none"; bytes: null; kind: null } | LogoResult;

export interface LogoCache {
  /** Load a logo, fetching each URL at most once for this cache. */
  load(url: string | null | undefined): Promise<CachedLogo>;
  /** Load (once) and embed in this document, with the outcome for its render event. */
  loadAndEmbed(
    doc: PDFDocument,
    url: string | null | undefined,
  ): Promise<{ image: PDFImage | null; outcome: LogoOutcome | "none" }>;
}

const NONE: CachedLogo = { outcome: "none", bytes: null, kind: null };

export function createLogoCache(options: LoadLogoOptions & { loader?: typeof loadLogo } = {}): LogoCache {
  const { loader = loadLogo, ...loadOptions } = options;
  const pending = new Map<string, Promise<LogoResult>>();

  const load = (url: string | null | undefined): Promise<CachedLogo> => {
    if (typeof url !== "string" || url.trim() === "") return Promise.resolve(NONE);
    let entry = pending.get(url);
    if (!entry) {
      // loadLogo never throws; an injected loader might, at once or later, and
      // either must still settle as a recorded outcome, never a rejection.
      entry = Promise.resolve()
        .then(() => loader(url, loadOptions))
        .catch(
        (): LogoResult => ({ outcome: "unavailable", bytes: null, kind: null }),
      );
      pending.set(url, entry);
    }
    return entry;
  };

  return {
    load,
    async loadAndEmbed(doc, url) {
      const result = await load(url);
      if (result.outcome === "none") return { image: null, outcome: "none" };
      // An image object belongs to one document, so the bytes are shared and
      // each document embeds its own copy.
      return { image: await embedLogo(doc, result), outcome: result.outcome };
    },
  };
}
