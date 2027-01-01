/**
 * D-03 (audit 2026-12-21) — which deployment is this, on any host?
 *
 * Production runs on DigitalOcean App Platform (.do/app.yaml), which sets
 * NODE_ENV=production and NEXTAUTH_URL=https://restoreassist.app and never
 * sets VERCEL_ENV. Guards that asked only `VERCEL_ENV === "production"` were
 * therefore off on the real production app. Every security guard that must
 * fail closed in production reads these helpers instead.
 *
 * Reads the environment through lib/env.ts (RA-7784) at call time, so it is
 * safe at module init and in tests.
 */
import { isProductionBuild, readEnv, vercelDeploymentTarget } from "@/lib/env";

/** The hosts the real production app serves. */
export const PRODUCTION_APP_HOSTS: readonly string[] = [
  "restoreassist.app",
  "www.restoreassist.app",
  "restoreassist.com.au",
  "www.restoreassist.com.au",
];

/**
 * True for any production build or runtime: NODE_ENV=production (DigitalOcean,
 * `next start`, Docker) or a Vercel production target. Fails closed: when in
 * doubt, a guard treats the deployment as production.
 */
export function isProductionRuntime(): boolean {
  return isProductionBuild() || vercelDeploymentTarget() === "production";
}

function hostOf(url: string | undefined): string | null {
  if (!url) return null;
  try {
    return new URL(url).hostname.toLowerCase();
  } catch {
    return null;
  }
}

/**
 * True when this deployment is configured to serve the real production
 * hosts: its NEXTAUTH_URL or ALLOWED_APP_HOSTS names restoreassist.app.
 * NEXT_PUBLIC_APP_URL is deliberately not read: it is a link-building value
 * that a sandbox or CI job may copy from production. No env flag can switch this off short of changing the
 * app's own address, which would break sign-in on the real site.
 */
export function servesProductionHost(): boolean {
  const hosts = new Set<string>();
  const authHost = hostOf(readEnv("NEXTAUTH_URL"));
  if (authHost) hosts.add(authHost);
  for (const h of (readEnv("ALLOWED_APP_HOSTS") ?? "").split(",")) {
    const trimmed = h.trim().toLowerCase();
    if (trimmed) hosts.add(trimmed);
  }
  return PRODUCTION_APP_HOSTS.some((h) => hosts.has(h));
}
