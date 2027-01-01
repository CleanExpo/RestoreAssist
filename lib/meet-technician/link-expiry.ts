export const HOUR = 60 * 60 * 1000;
export const DAY = 24 * HOUR;
export const VISIT_GRACE = 3 * DAY;
export const DEFAULT_LIFETIME = 7 * DAY;
export const MIN_LIFETIME = HOUR;
export const MAX_LIFETIME = 30 * DAY;

export function computeMeetLinkExpiry({now, latestVisitAt}: {now: Date; latestVisitAt: Date | null}) {
  const start = now.getTime();
  const end = latestVisitAt ? latestVisitAt.getTime() + VISIT_GRACE : start + DEFAULT_LIFETIME;
  return new Date(Math.min(start + MAX_LIFETIME, Math.max(start + MIN_LIFETIME, end)));
}
