/**
 * Canonical public app URL for links embedded in outbound email.
 *
 * Falls back to the PRODUCTION origin — never localhost — so a missing
 * NEXT_PUBLIC_APP_URL in a deployed environment cannot leak
 * http://localhost:3000 links into customer emails (2026-07-03 SHIPIT
 * audit, email-layer defect d).
 */
export const PRODUCTION_APP_URL = "https://restoreassist.app";

/** The address this deployment was given, or null when nobody set one. */
export function getConfiguredAppUrl(): string | null {
  // Strip trailing slashes so callers can safely append paths.
  return process.env.NEXT_PUBLIC_APP_URL?.trim().replace(/\/+$/, "") || null;
}

export function getAppUrl(): string {
  return getConfiguredAppUrl() ?? PRODUCTION_APP_URL;
}
