import { getConfiguredAppUrl, PRODUCTION_APP_URL } from "@/lib/app-url";

/**
 * The web address of this company's own server, or null when it has not been
 * set. Never falls back to restoreassist.app, which is not a client's server.
 * Only the origin is returned: no path, query or sign-in detail.
 */
export function ownServerAddress(): string | null {
  const configured = getConfiguredAppUrl();
  if (!configured || !URL.canParse(configured)) return null;
  const url = new URL(configured);
  if (url.protocol !== "https:" && url.protocol !== "http:") return null;
  return url.origin === PRODUCTION_APP_URL ? null : url.origin;
}
