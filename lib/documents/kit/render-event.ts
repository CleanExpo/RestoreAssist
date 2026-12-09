/**
 * RestoreAssist document kit — render event (RA-9029, AC-8 of the document
 * design spec).
 *
 * One structured event per rendered document, with counts and fixed codes
 * only: never customer content (no names, addresses, notes or file names).
 * Every field is rebuilt from a closed set of values, so free text passed in
 * by a caller cannot reach the log.
 *
 * A degradation is also logged at warn, at most once per organisation, part
 * and reason within a bounded window of 10,000 distinct keys per process.
 * When the window fills it restarts, so a very long-lived process may warn
 * again for the same organisation; that is accepted to keep memory bounded.
 *
 * Sink: console, which DigitalOcean App Platform captures as runtime logs.
 * `.do/app.yaml` configures no `log_destinations`, so there is no long-term
 * retention beyond DigitalOcean's runtime log window.
 */

import { createHash } from "node:crypto";
import type { LogoOutcome } from "./logo";
import { KIT_DOC_TYPES, type KitDocType } from "./rollout";

export type DegradedPart = "logo" | "colour" | "photo" | "signature" | "text";

/** The only reasons a degradation may carry. Anything else is logged as "other". */
export const DEGRADE_REASONS = [
  "timeout",
  "too-large",
  "bad-type",
  "blocked",
  "unavailable",
  "low-contrast",
  "unparseable",
  "absent",
  "dropped-glyphs",
  "broken-token",
  "other",
] as const;

export type DegradeReasonCode = (typeof DEGRADE_REASONS)[number];

export interface Degradation {
  part: DegradedPart;
  reason: DegradeReasonCode;
}

export interface RenderEvent {
  docType: KitDocType;
  organisationId: string | null;
  /** The user whose action triggered the render, or "system" for package builds with no user. */
  actorUserId: string;
  pages: number;
  bytes: number;
  durationMs: number;
  /** "none" when the document had no logo to load. */
  logoOutcome: LogoOutcome | "none";
  degraded: Degradation[];
}

export interface RenderEventLogger {
  info: (message: string, payload: Record<string, unknown>) => void;
  warn: (message: string, payload: Record<string, unknown>) => void;
}

const consoleLogger: RenderEventLogger = {
  info: (message, payload) => console.info(message, payload),
  warn: (message, payload) => console.warn(message, payload),
};

const LOGO_OUTCOMES: ReadonlySet<string> = new Set([
  "ok",
  "timeout",
  "too-large",
  "bad-type",
  "blocked",
  "unavailable",
  "none",
]);
const PARTS: ReadonlySet<string> = new Set(["logo", "colour", "photo", "signature", "text"]);
const REASONS: ReadonlySet<string> = new Set(DEGRADE_REASONS);
const DOC_TYPES: ReadonlySet<string> = new Set(KIT_DOC_TYPES);
/**
 * User and organisation ids are Prisma `cuid()` values: "c" plus 24 lowercase
 * base-36 characters. Only that exact shape (or "system" for the actor) is
 * logged as given.
 */
const CUID = /^c[a-z0-9]{24}$/;

/** Warned keys (organisation + part + reason), bounded; see the file comment. */
const warned = new Set<string>();
export const WARNED_WINDOW = 10_000;

/** Test hook: forget which organisations have been warned about. */
export function resetRenderEventWarnings(): void {
  warned.clear();
}

/** A whole, non-negative, safe count; otherwise -1 so a bad value is visible. */
function wholeCount(n: unknown): number {
  return typeof n === "number" && Number.isSafeInteger(n) && n >= 0 ? n : -1;
}

/** Milliseconds rounded to whole ms; -1 when not a finite, non-negative, safe value. */
function duration(n: unknown): number {
  if (typeof n !== "number" || !Number.isFinite(n) || n < 0) return -1;
  const ms = Math.round(n);
  return Number.isSafeInteger(ms) ? ms : -1;
}

/**
 * Every other value is replaced by a one-way digest, so caller text (a name,
 * an email) can never reach the log, while repeats of the same bad value can
 * still be correlated. A missing or non-string value becomes "invalid".
 */
function loggableId(id: unknown, allowSystem: boolean): string {
  if (typeof id !== "string") return "invalid";
  if (CUID.test(id) || (allowSystem && id === "system")) return id;
  return `digest:${createHash("sha256").update(id).digest("hex").slice(0, 12)}`;
}

function safely(call: () => void): void {
  try {
    call();
  } catch {
    // A failed sink must never fail a download or suppress the other sink.
  }
}

/** Emit the render event. Never throws. */
export function emitRenderEvent(
  event: RenderEvent,
  logger: RenderEventLogger = consoleLogger,
): void {
  let payload: {
    docType: string;
    organisationId: string | null;
    actorUserId: string;
    pages: number;
    bytes: number;
    durationMs: number;
    logoOutcome: string;
    degraded: Degradation[];
  };
  try {
    const degraded: Degradation[] = (Array.isArray(event.degraded) ? event.degraded : []).map((d) => ({
      part: PARTS.has(d?.part) ? d.part : "logo",
      reason: REASONS.has(d?.reason) ? d.reason : "other",
    }));
    payload = {
      docType: DOC_TYPES.has(event.docType) ? event.docType : "unknown",
      organisationId: event.organisationId == null ? null : loggableId(event.organisationId, false),
      actorUserId: loggableId(event.actorUserId, true),
      pages: wholeCount(event.pages),
      bytes: wholeCount(event.bytes),
      durationMs: duration(event.durationMs),
      logoOutcome: LOGO_OUTCOMES.has(event.logoOutcome) ? event.logoOutcome : "unknown",
      degraded,
    };
  } catch {
    return;
  }

  safely(() => logger.info("[document-render]", payload));

  for (const d of payload.degraded) {
    const key = `${payload.organisationId ?? "-"}|${d.part}|${d.reason}`;
    if (warned.has(key)) continue;
    if (warned.size >= WARNED_WINDOW) warned.clear();
    warned.add(key);
    safely(() =>
      logger.warn("[document-render] degraded", {
        docType: payload.docType,
        organisationId: payload.organisationId,
        part: d.part,
        reason: d.reason,
      }),
    );
  }
}
