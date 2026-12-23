import "server-only";

import type { NextRequest, NextResponse } from "next/server";
import { fromException } from "@/lib/api-errors";
import { forgetIdempotentResponse } from "@/lib/idempotency";
import { prisma } from "@/lib/prisma";
import { stripe } from "@/lib/stripe";
import { foundingTrialGrantInProgress } from "./founding-trial-grant";

/**
 * Run a checkout only while no Founding Trial grant is being checked for this
 * owner, or for the business the purchase is for (`purchaseWorkspaceId`, when
 * the buyer may not own it). Wrap it around the idempotency cache, so both checks also cover a
 * retry that is answered with a saved link:
 * - before: nothing is started, and no Stripe customer is created;
 * - after: a payment link is handed out only if no grant has started since. The
 *   reply's own `workspaceId` is checked too, because a saved link stays for the
 *   business it was made for even if the buyer has since moved to another.
 */
export async function checkoutOutsideGrant(
  request: NextRequest,
  userId: string,
  stage: string,
  refuse: () => NextResponse,
  run: () => Promise<NextResponse>,
  purchaseWorkspaceId?: () => Promise<string | null>,
): Promise<NextResponse> {
  const workspaceIds: string[] = [];
  try {
    const purchaseFor = await purchaseWorkspaceId?.();
    if (purchaseFor) workspaceIds.push(purchaseFor);
    if (await foundingTrialGrantInProgress(prisma, userId, workspaceIds)) return refuse();
  } catch (err) {
    return fromException(request, err, { stage });
  }
  const response = await run();
  if (!response.ok) return response;
  try {
    const body = (await response.clone().json()) as {
      url?: unknown;
      sessionId?: unknown;
      workspaceId?: unknown;
    } | null;
    if (!body?.url) return response;
    if (typeof body.workspaceId === "string") workspaceIds.push(body.workspaceId);
    if (!(await foundingTrialGrantInProgress(prisma, userId, workspaceIds))) return response;
    // Forget the saved reply before closing its session, so a later retry with
    // the same key starts a new checkout instead of getting a dead link.
    await forgetIdempotentResponse(request, userId);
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
