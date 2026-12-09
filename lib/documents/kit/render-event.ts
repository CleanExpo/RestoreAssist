/**
 * RestoreAssist document kit — render event (RA-9029, spec §11, AC-8).
 *
 * One structured event per rendered document, with counts and outcomes only:
 * never customer content (no names, addresses, notes or file names).
 * Any degradation is also logged at warn, once per organisation per process,
 * so a contractor with a broken logo does not flood the log on a 25-report ZIP.
 *
 * Sink: console, which DigitalOcean App Platform captures as runtime logs.
 * `.do/app.yaml` configures no `log_destinations`, so there is no long-term
 * retention beyond DigitalOcean's runtime log window.
 */

import type { LogoOutcome } from "./logo";
import type { KitDocType } from "./rollout";

export type DegradedPart = "logo" | "colour";

export interface Degradation {
  part: DegradedPart;
  /** A short machine reason, e.g. a logo outcome or "low-contrast". */
  reason: string;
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

/** Organisations already warned about in this process, keyed by org + part + reason. */
const warned = new Set<string>();
const WARNED_LIMIT = 10_000;

/** Test hook: forget which organisations have been warned about. */
export function resetRenderEventWarnings(): void {
  warned.clear();
}

function finiteCount(n: number): number {
  return Number.isFinite(n) && n >= 0 ? Math.round(n) : -1;
}

/**
 * Emit the render event. Builds the payload from named fields only, so an
 * extra property on the input (customer content) can never reach the log.
 * Never throws: logging must not fail a download.
 */
export function emitRenderEvent(
  event: RenderEvent,
  logger: RenderEventLogger = consoleLogger,
): void {
  try {
    const degraded = event.degraded.map((d) => ({ part: d.part, reason: String(d.reason).slice(0, 40) }));
    const payload = {
      docType: event.docType,
      organisationId: event.organisationId,
      actorUserId: event.actorUserId,
      pages: finiteCount(event.pages),
      bytes: finiteCount(event.bytes),
      durationMs: finiteCount(event.durationMs),
      logoOutcome: event.logoOutcome,
      degraded,
    };
    logger.info("[document-render]", payload);

    for (const d of degraded) {
      const key = `${event.organisationId ?? "-"}|${d.part}|${d.reason}`;
      if (warned.has(key)) continue;
      if (warned.size >= WARNED_LIMIT) warned.clear();
      warned.add(key);
      logger.warn("[document-render] degraded", {
        docType: event.docType,
        organisationId: event.organisationId,
        part: d.part,
        reason: d.reason,
      });
    }
  } catch {
    // Logging is best effort; a render must never fail because of it.
  }
}
