/**
 * One safe way to fetch a tenant logo for a document (RA-9025).
 *
 * Every PDF renderer used to fetch the logo URL itself, each with its own
 * rules: some had no time limit, no size limit, or no SSRF guard at all, and
 * a logo host that never answered held the whole PDF request open. This
 * module is the single owner of that fetch. Renderers call `loadLogo` (or
 * `loadAndEmbedLogo`) and never call `fetch` for a logo themselves.
 *
 * Rules, all enforced here:
 * - the URL, and every redirect target, must pass `isSafePublicHttpsUrl`
 *   (https only, every resolved address public);
 * - one deadline (default 3 s) covers the guard's DNS lookup, the request,
 *   every redirect and the body;
 * - the body is capped (default 1 MB), checked against Content-Length and
 *   again while streaming;
 * - the bytes must start with a PNG or JPEG signature (the URL and the
 *   Content-Type header are not trusted);
 * - a failure never throws: the caller gets `bytes: null` and draws the
 *   document without the logo.
 *
 * Known limit: the guard resolves the host, then fetch resolves it again, so
 * a DNS answer that changes between the two (rebinding) is not covered. The
 * redirect re-check and the deadline still bound what such a host can do.
 */
import type { PDFDocument, PDFImage } from "pdf-lib";
import { isSafePublicHttpsUrl } from "@/lib/security/safe-external-url";

export const LOGO_TIMEOUT_MS = 3000;
export const LOGO_MAX_BYTES = 1024 * 1024;
export const LOGO_MAX_REDIRECTS = 3;
/** The most any caller may raise the size cap to (the setup colour job uses it). */
export const LOGO_MAX_BYTES_CEILING = 5 * 1024 * 1024;

export type LogoOutcome =
  | "ok"
  | "timeout"
  | "too-large"
  | "bad-type"
  | "blocked"
  | "unavailable";

export type LogoKind = "png" | "jpg";

export interface LogoResult {
  outcome: LogoOutcome;
  bytes: Uint8Array | null;
  /** Sniffed from the bytes; null when not PNG/JPEG or not loaded. */
  kind: LogoKind | null;
}

export interface LoadLogoOptions {
  timeoutMs?: number;
  maxBytes?: number;
  maxRedirects?: number;
  /**
   * When false, bytes of any image type are returned (kind may be null).
   * Used by the setup colour extractor, which reads WebP and SVG too.
   * PDF renderers keep the default: pdf-lib embeds only PNG and JPEG.
   */
  requirePngOrJpeg?: boolean;
  /** Test seams. Production code never passes these. */
  fetchImpl?: typeof fetch;
  isSafe?: (url: string) => Promise<boolean>;
}

class LogoFailure extends Error {
  constructor(readonly outcome: Exclude<LogoOutcome, "ok">) {
    super(outcome);
  }
}

const PNG_SIGNATURE = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
const JPEG_SIGNATURE = [0xff, 0xd8, 0xff];

export function sniffLogoKind(bytes: Uint8Array): LogoKind | null {
  const startsWith = (sig: number[]) =>
    bytes.length >= sig.length && sig.every((b, i) => bytes[i] === b);
  if (startsWith(PNG_SIGNATURE)) return "png";
  if (startsWith(JPEG_SIGNATURE)) return "jpg";
  return null;
}

/** Reject as soon as the deadline fires, even if `work` ignores the signal. */
function beforeDeadline<T>(work: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) return Promise.reject(new LogoFailure("timeout"));
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(new LogoFailure("timeout"));
    signal.addEventListener("abort", onAbort, { once: true });
    work.then(
      (value) => {
        signal.removeEventListener("abort", onAbort);
        resolve(value);
      },
      (error) => {
        signal.removeEventListener("abort", onAbort);
        reject(error);
      },
    );
  });
}

async function readCapped(
  res: Response,
  maxBytes: number,
  signal: AbortSignal,
): Promise<Uint8Array> {
  const declared = Number(res.headers.get("content-length"));
  if (Number.isFinite(declared) && declared > maxBytes) {
    void res.body?.cancel().catch(() => {});
    throw new LogoFailure("too-large");
  }
  if (!res.body) {
    const buf = new Uint8Array(await beforeDeadline(res.arrayBuffer(), signal));
    if (buf.byteLength > maxBytes) throw new LogoFailure("too-large");
    return buf;
  }
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await beforeDeadline(reader.read(), signal);
      if (done) break;
      total += value.byteLength;
      if (total > maxBytes) throw new LogoFailure("too-large");
      chunks.push(value);
    }
  } catch (error) {
    void reader.cancel().catch(() => {});
    throw error;
  }
  const out = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return out;
}

/**
 * A caller may only tighten a limit, never loosen or switch it off: an
 * override is used when it is an integer inside [min, ceiling], otherwise the
 * default applies. Every limit goes through this one function, so no value
 * (NaN, negative, fractional, huge) can reach AbortSignal.timeout or a
 * comparison unchecked.
 */
function limit(value: number | undefined, min: number, ceiling: number, fallback: number): number {
  return Number.isInteger(value) && (value as number) >= min && (value as number) <= ceiling
    ? (value as number)
    : fallback;
}

function hostOf(url: string): string {
  try {
    return new URL(url).host;
  } catch {
    return "invalid-url";
  }
}

function isRedirect(status: number): boolean {
  return status === 301 || status === 302 || status === 303 || status === 307 || status === 308;
}

/**
 * Fetch a logo under the rules above. Never throws. Logs one warning per
 * failure naming the outcome and host only (never the full URL, which may
 * carry a signed token).
 */
export async function loadLogo(
  url: string | null | undefined,
  options: LoadLogoOptions = {},
): Promise<LogoResult> {
  if (!url) return { outcome: "blocked", bytes: null, kind: null };

  const timeoutMs = limit(options.timeoutMs, 1, LOGO_TIMEOUT_MS, LOGO_TIMEOUT_MS);
  const maxBytes = limit(options.maxBytes, 1, LOGO_MAX_BYTES_CEILING, LOGO_MAX_BYTES);
  const maxRedirects = limit(options.maxRedirects, 0, LOGO_MAX_REDIRECTS, LOGO_MAX_REDIRECTS);
  const requirePngOrJpeg = options.requirePngOrJpeg ?? true;
  const fetchImpl = options.fetchImpl ?? fetch;
  const isSafe = options.isSafe ?? isSafePublicHttpsUrl;
  const signal = AbortSignal.timeout(timeoutMs);

  let current = url;
  try {
    for (let hop = 0; ; hop++) {
      if (!(await beforeDeadline(isSafe(current), signal))) {
        throw new LogoFailure("blocked");
      }
      const res = await beforeDeadline(
        fetchImpl(current, { signal, redirect: "manual" }),
        signal,
      );
      if (isRedirect(res.status)) {
        void res.body?.cancel().catch(() => {});
        const location = res.headers.get("location");
        if (!location || hop >= maxRedirects) throw new LogoFailure("blocked");
        current = new URL(location, current).toString();
        continue;
      }
      if (!res.ok) {
        void res.body?.cancel().catch(() => {});
        throw new LogoFailure("unavailable");
      }
      const bytes = await readCapped(res, maxBytes, signal);
      const kind = sniffLogoKind(bytes);
      if (!kind && requirePngOrJpeg) throw new LogoFailure("bad-type");
      return { outcome: "ok", bytes, kind };
    }
  } catch (error) {
    const outcome: Exclude<LogoOutcome, "ok"> =
      error instanceof LogoFailure
        ? error.outcome
        : signal.aborted
          ? "timeout"
          : "unavailable";
    console.warn(`[document-logo] ${outcome} host=${hostOf(current)}`);
    return { outcome, bytes: null, kind: null };
  }
}

/** Embed a loaded logo; null when there is nothing usable to draw. */
export async function embedLogo(
  doc: PDFDocument,
  result: LogoResult,
): Promise<PDFImage | null> {
  if (result.outcome !== "ok" || !result.bytes || !result.kind) return null;
  try {
    return result.kind === "png"
      ? await doc.embedPng(result.bytes)
      : await doc.embedJpg(result.bytes);
  } catch {
    console.warn("[document-logo] embed-failed");
    return null;
  }
}

/** The one call a PDF renderer makes for its logo. */
export async function loadAndEmbedLogo(
  doc: PDFDocument,
  url: string | null | undefined,
  options?: LoadLogoOptions,
): Promise<PDFImage | null> {
  if (!url) return null;
  return embedLogo(doc, await loadLogo(url, options));
}
