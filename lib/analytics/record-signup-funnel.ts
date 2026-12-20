/**
 * Writes one public funnel row. Failures are logged and swallowed: a missing
 * table or a locked database must not stop sign-up or the first report.
 */

import type { FirstTouch } from "@/lib/analytics/attribution";
import {
  funnelAttributionFields,
  REFERRER_BUCKETS,
  type FunnelEventName,
  type ReferrerBucket,
} from "@/lib/analytics/signup-funnel";
import { prisma } from "@/lib/prisma";

function asBucket(value: string | null | undefined): ReferrerBucket | null {
  if (!value) return null;
  return (REFERRER_BUCKETS as readonly string[]).includes(value)
    ? (value as ReferrerBucket)
    : null;
}

export async function recordPublicFunnelEvent(input: {
  eventName: FunnelEventName;
  attribution: FirstTouch | null;
  userId?: string | null;
  /** Already-bucketed host, used when copying an earlier row. */
  referrerHost?: string | null;
}): Promise<void> {
  const fields = funnelAttributionFields(input.attribution);
  const referrerHost = asBucket(input.referrerHost) ?? fields.referrerHost;
  try {
    await prisma.publicFunnelEvent.create({
      data: {
        eventName: input.eventName,
        referrerHost,
        ref: fields.ref,
        utmSource: fields.utmSource,
        utmMedium: fields.utmMedium,
        utmCampaign: fields.utmCampaign,
        utmContent: fields.utmContent,
        utmTerm: fields.utmTerm,
        userId: input.userId ?? null,
      },
    });
  } catch (err) {
    console.error(
      "[signup-funnel] write failed:",
      err instanceof Error ? err.name : "unknown",
    );
  }
}

/** How long a request waits for a funnel write before carrying on. */
export const FUNNEL_WRITE_BUDGET_MS = 400;

/**
 * recordPublicFunnelEvent, but never waits longer than the budget: a slow or
 * locked database must not hold up sign-up or sign-in. The write carries on in
 * the background and still logs its own failure.
 */
export async function recordPublicFunnelEventWithin(
  input: Parameters<typeof recordPublicFunnelEvent>[0],
  budgetMs = FUNNEL_WRITE_BUDGET_MS,
): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  await Promise.race([
    recordPublicFunnelEvent(input),
    new Promise<void>((resolve) => {
      timer = setTimeout(resolve, budgetMs);
    }),
  ]);
  if (timer) clearTimeout(timer);
}

/** Keeps the first report on the same referrer column as the trial it came from. */
export async function recordFirstReportCreated(userId: string): Promise<void> {
  let referrerHost: string | null = null;
  let attribution: FirstTouch | null = null;
  try {
    const prior = await prisma.publicFunnelEvent.findFirst({
      where: { userId, eventName: "signup_succeeded" },
      orderBy: { createdAt: "desc" },
      select: {
        referrerHost: true,
        ref: true,
        utmSource: true,
        utmMedium: true,
        utmCampaign: true,
        utmContent: true,
        utmTerm: true,
      },
    });
    if (prior) {
      referrerHost = prior.referrerHost;
      attribution = {
        ref: prior.ref ?? undefined,
        source: prior.utmSource ?? undefined,
        medium: prior.utmMedium ?? undefined,
        campaign: prior.utmCampaign ?? undefined,
        content: prior.utmContent ?? undefined,
        term: prior.utmTerm ?? undefined,
      };
    }
  } catch {
    attribution = null;
  }
  await recordPublicFunnelEvent({
    eventName: "first_report_created",
    attribution,
    referrerHost,
    userId,
  });
}
