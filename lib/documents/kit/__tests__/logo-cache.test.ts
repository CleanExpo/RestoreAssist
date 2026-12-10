import { PDFDocument } from "pdf-lib";
import { describe, expect, it, vi } from "vitest";
import type { LogoResult } from "../logo";
import { createLogoCache } from "../logo-cache";

const URL_A = "https://logos.example/a.png";
const URL_B = "https://logos.example/b.png";

function counting(result: LogoResult, delayMs = 5) {
  return vi.fn(
    (_url: string) => new Promise<LogoResult>((resolve) => setTimeout(() => resolve(result), delayMs)),
  );
}

const TIMEOUT: LogoResult = { outcome: "timeout", bytes: null, kind: null };
const UNAVAILABLE: LogoResult = { outcome: "unavailable", bytes: null, kind: null };

describe("RA-9032 per-batch logo cache", () => {
  it("[K16] concurrent loads of one URL on one cache fetch once", async () => {
    const loader = counting(UNAVAILABLE);
    const cache = createLogoCache({ loader });
    const results = await Promise.all(Array.from({ length: 25 }, () => cache.load(URL_A)));
    expect(loader).toHaveBeenCalledTimes(1);
    expect(new Set(results.map((r) => r.outcome))).toEqual(new Set(["unavailable"]));
    await cache.load(URL_A);
    expect(loader).toHaveBeenCalledTimes(1);
    await cache.load(URL_B);
    expect(loader).toHaveBeenCalledTimes(2);
  });

  it("[K17] two caches fetch twice; nothing is shared between them", async () => {
    const loader = counting(UNAVAILABLE);
    const first = createLogoCache({ loader });
    const second = createLogoCache({ loader });
    await Promise.all([first.load(URL_A), second.load(URL_A)]);
    expect(loader).toHaveBeenCalledTimes(2);
    // Without a cache, renders still call the phase 0 loader directly; logo.ts is unchanged,
    // and its own tests (logo.test.ts, renderer-logo-fetch.test.ts) still cover that path.
    const fresh = createLogoCache({ loader });
    await fresh.load(URL_A);
    expect(loader).toHaveBeenCalledTimes(3);
  });

  it("[K18] a timeout is fetched once and every document on the cache reports it; no URL reports none", async () => {
    const loader = counting(TIMEOUT);
    const cache = createLogoCache({ loader });
    const docs = await Promise.all([PDFDocument.create(), PDFDocument.create()]);
    const embedded = await Promise.all(docs.map((d) => cache.loadAndEmbed(d, URL_A)));
    expect(loader).toHaveBeenCalledTimes(1);
    expect(embedded).toEqual([
      { image: null, outcome: "timeout" },
      { image: null, outcome: "timeout" },
    ]);
    for (const none of [null, undefined, "", "   "]) {
      expect(await cache.load(none)).toEqual({ outcome: "none", bytes: null, kind: null });
      expect(await cache.loadAndEmbed(docs[0], none)).toEqual({ image: null, outcome: "none" });
    }
    expect(loader).toHaveBeenCalledTimes(1);

    const throwing = vi.fn(() => Promise.reject(new Error("boom")));
    const guarded = createLogoCache({ loader: throwing });
    expect((await guarded.load(URL_A)).outcome).toBe("unavailable");

    // A loader that throws at once, before returning a promise, settles the same way, once.
    const syncThrow = vi.fn((): Promise<LogoResult> => {
      throw new Error("sync");
    });
    const syncCache = createLogoCache({ loader: syncThrow });
    expect((await syncCache.load(URL_A)).outcome).toBe("unavailable");
    expect((await syncCache.load(URL_A)).outcome).toBe("unavailable");
    expect(syncThrow).toHaveBeenCalledTimes(1);
  });
});
