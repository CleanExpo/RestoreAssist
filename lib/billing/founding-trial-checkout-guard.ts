import "server-only";

import type { NextRequest, NextResponse } from "next/server";
import { fromException } from "@/lib/api-errors";
import { prisma } from "@/lib/prisma";
import { stripe } from "@/lib/stripe";
import { foundingTrialGrantInProgress } from "./founding-trial-grant";

/**
 * Start a checkout only while no Founding Trial grant is being checked for this
 * owner, or for the business the purchase is for (`workspaceId`, when the buyer
 * may not own it). Wrap it around the idempotency cache, so a retry waits too.
 *
 * `run` asks again itself once its checkout exists, before its link is saved or
 * returned. Together that is enough: a checkout made before the hold is open in
 * Stripe when the grant looks for the last time, and the grant then refuses.
 * So a saved link is replayed as it is. Forgetting one here would let a retry
 * buy a second time something already paid for.
 *
 * `run` must call `made` with each checkout it creates. One whose link the buyer
 * does not get is closed, or it would stop a grant until it expires.
 */
export async function checkoutOutsideGrant(
  request: NextRequest,
  buyer: { userId: string; workspaceId?: string | null },
  stage: string,
  refuse: () => NextResponse,
  run: (made: (sessionId: string) => void) => Promise<NextResponse>,
): Promise<NextResponse> {
  const created: string[] = [];
  try {
    const alsoFor = buyer.workspaceId ? [buyer.workspaceId] : [];
    if (await foundingTrialGrantInProgress(prisma, buyer.userId, alsoFor)) {
      return refuse();
    }
    const response = await run((sessionId) => created.push(sessionId));
    if (!response.ok) await closeAll(created);
    return response;
  } catch (err) {
    await closeAll(created);
    return fromException(request, err, { stage });
  }
}

/** Tidy-up only, so it never throws: nobody holds the link to pay it. */
async function closeAll(sessionIds: readonly string[]): Promise<void> {
  for (const id of sessionIds) {
    try {
      await stripe.checkout.sessions.expire(id);
    } catch (err) {
      console.error("[checkout] could not expire withheld session", id, err);
    }
  }
}
