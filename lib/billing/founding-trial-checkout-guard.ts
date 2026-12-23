import "server-only";

import type { NextRequest, NextResponse } from "next/server";
import { fromException } from "@/lib/api-errors";
import { forgetIdempotentResponse } from "@/lib/idempotency";
import { prisma } from "@/lib/prisma";
import { stripe } from "@/lib/stripe";
import { foundingTrialGrantInProgress } from "./founding-trial-grant";

/**
 * Close a checkout whose link is not being handed out, or it would stop a
 * grant until it expires. Tidy-up only, so it never throws: the withheld link
 * is what keeps it unpaid.
 */
export async function closeWithheldCheckout(sessionId: string): Promise<void> {
  try {
    await stripe.checkout.sessions.expire(sessionId);
  } catch (err) {
    console.error("[checkout] could not expire withheld session", sessionId, err);
  }
}

/**
 * Run a checkout only while no Founding Trial grant is being checked for this
 * owner, or for the business the purchase is for (`workspaceId`, when the buyer
 * may not own it). Wrap it around the idempotency cache, so both checks also
 * cover a retry that is answered with a saved link:
 * - before: nothing is started, and no Stripe customer is created;
 * - after: a payment link is handed out only if no grant has started since. A
 *   link withheld here, or because that check failed, is closed and its saved
 *   reply forgotten, so a retry starts a new checkout.
 *
 * `scope` is the idempotency scope `run` saves its reply under.
 */
export async function checkoutOutsideGrant(
  request: NextRequest,
  buyer: { userId: string; workspaceId?: string | null; scope: string },
  stage: string,
  refuse: () => NextResponse,
  run: () => Promise<NextResponse>,
): Promise<NextResponse> {
  const grantInProgress = () =>
    foundingTrialGrantInProgress(
      prisma,
      buyer.userId,
      buyer.workspaceId ? [buyer.workspaceId] : [],
    );
  try {
    if (await grantInProgress()) return refuse();
  } catch (err) {
    return fromException(request, err, { stage });
  }
  const response = await run();
  if (!response.ok) return response;

  const reply = await response.clone().text();
  const link = paymentLink(reply);
  if (!link) return response;

  let withheld: NextResponse;
  try {
    if (!(await grantInProgress())) return response;
    withheld = refuse();
  } catch (err) {
    withheld = fromException(request, err, { stage });
  }
  if (link.sessionId) await closeWithheldCheckout(link.sessionId);
  try {
    await forgetIdempotentResponse(request, buyer.scope, reply);
  } catch (err) {
    console.error("[checkout] could not forget a withheld reply", err);
  }
  return withheld;
}

/** The payment link in a checkout reply, or null when it carries none. */
function paymentLink(reply: string): { sessionId: string | null } | null {
  let body: { url?: unknown; sessionId?: unknown } | null;
  try {
    body = JSON.parse(reply);
  } catch {
    return null;
  }
  if (!body?.url) return null;
  return { sessionId: typeof body.sessionId === "string" ? body.sessionId : null };
}
