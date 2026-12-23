import "server-only";

import type { NextRequest, NextResponse } from "next/server";
import { fromException } from "@/lib/api-errors";
import { prisma } from "@/lib/prisma";
import { stripe } from "@/lib/stripe";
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
    const body = (await response.clone().json()) as {
      url?: unknown;
      sessionId?: unknown;
    } | null;
    if (!body?.url) return response;
    if (!(await foundingTrialGrantInProgress(prisma, userId))) return response;
    // Close the withheld session, or it would stop the grant until it expires.
    // Tidy-up only: the withheld link is what keeps it unpaid.
    if (typeof body.sessionId === "string") {
      const sessionId = body.sessionId;
      await stripe.checkout.sessions.expire(sessionId).catch((err: unknown) =>
        console.error("[checkout] could not expire withheld session", sessionId, err),
      );
    }
    return refuse();
  } catch (err) {
    return fromException(request, err, { stage });
  }
}
