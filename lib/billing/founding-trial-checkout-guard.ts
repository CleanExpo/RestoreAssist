import "server-only";

import type { NextRequest, NextResponse } from "next/server";
import { fromException } from "@/lib/api-errors";
import { prisma } from "@/lib/prisma";
import { foundingTrialGrantInProgress } from "./founding-trial-grant";

/**
 * Run a checkout only while no Founding Trial grant is being checked for this
 * owner. Wrap it around the idempotency cache, so both checks also cover a
 * retry that is answered with a saved link:
 * - before: nothing is started, and no Stripe customer is created;
 * - after: a payment link is handed out only if no grant has started since.
 */
export async function checkoutOutsideGrant(
  request: NextRequest,
  userId: string,
  stage: string,
  refuse: () => NextResponse,
  run: () => Promise<NextResponse>,
): Promise<NextResponse> {
  try {
    if (await foundingTrialGrantInProgress(prisma, userId)) return refuse();
  } catch (err) {
    return fromException(request, err, { stage });
  }
  const response = await run();
  if (!response.ok) return response;
  try {
    const body = (await response.clone().json()) as { url?: unknown } | null;
    if (!body?.url) return response;
    return (await foundingTrialGrantInProgress(prisma, userId)) ? refuse() : response;
  } catch (err) {
    return fromException(request, err, { stage });
  }
}
