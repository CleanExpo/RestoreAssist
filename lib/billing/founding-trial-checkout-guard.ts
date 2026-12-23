import "server-only";

import type { NextRequest, NextResponse } from "next/server";
import { apiError, fromException } from "@/lib/api-errors";
import { forgetIdempotentResponse } from "@/lib/idempotency";
import { prisma } from "@/lib/prisma";
import { stripe } from "@/lib/stripe";
import { foundingTrialGrantInProgress } from "./founding-trial-grant";

/** A Stripe Checkout and, for an add-on, the business it was made for. */
export interface CheckoutMade {
  id: string;
  workspaceId?: string | null;
}

/**
 * Hand out a checkout's payment link only while it is safe to pay:
 * - no Founding Trial grant is being checked for this owner, or for the
 *   business the purchase is for (`workspaceId`, when the buyer may not own
 *   it). Asked before anything starts and again before the link goes out.
 * - a saved link (a retry answered from the idempotency cache) is still open in
 *   Stripe and, for an add-on, is for the business the buyer is in now. Stripe
 *   is asked, because the saved reply cannot know what happened since.
 *
 * Wrap it around the idempotency cache. `run` must call `made` as soon as a
 * checkout exists: whatever goes wrong after that, one whose link the buyer does
 * not get is closed here, or it would stop a grant until it expires.
 */
export async function checkoutOutsideGrant(
  request: NextRequest,
  buyer: { userId: string; workspaceId?: string | null },
  stage: string,
  refuse: () => NextResponse,
  run: (made: (checkout: CheckoutMade) => void) => Promise<NextResponse>,
): Promise<NextResponse> {
  const grantInProgress = (alsoFor?: string | null) =>
    foundingTrialGrantInProgress(
      prisma,
      buyer.userId,
      [buyer.workspaceId, alsoFor].filter((id): id is string => !!id),
    );

  const created: CheckoutMade[] = [];
  try {
    if (await grantInProgress()) return refuse();

    const response = await run((checkout) => created.push(checkout));
    const reply = response.ok ? await response.clone().text() : "";
    const link = paymentLink(reply);
    if (!link) {
      await closeAll(created);
      return response;
    }

    const fresh = created.find((c) => c.id === link.sessionId);
    if (fresh) {
      if (!(await grantInProgress(fresh.workspaceId))) return response;
      await closeAll(created);
      await forget(request, buyer.userId, reply);
      return refuse();
    }

    const saved = await savedCheckout(link.sessionId);
    // Already paid: nothing can be paid twice through it, and starting again
    // could sell the same thing twice.
    if (saved.status === "complete") return response;
    const otherBusiness =
      buyer.workspaceId !== undefined &&
      !!saved.workspaceId &&
      saved.workspaceId !== buyer.workspaceId;
    const usable = saved.status === "open" && !otherBusiness;
    if (usable && !(await grantInProgress(saved.workspaceId))) return response;
    if (saved.status === "open") await closeAll([saved]);
    await forget(request, buyer.userId, reply);
    return usable ? refuse() : linkClosed(request);
  } catch (err) {
    await closeAll(created);
    return fromException(request, err, { stage });
  }
}

/** Tidy-up only, so it never throws: the withheld link is what keeps it unpaid. */
async function closeAll(checkouts: readonly CheckoutMade[]): Promise<void> {
  for (const { id } of checkouts) {
    try {
      await stripe.checkout.sessions.expire(id);
    } catch (err) {
      console.error("[checkout] could not expire withheld session", id, err);
    }
  }
}

/**
 * Lets a retry with the same key start a new checkout. If it fails, the retry
 * is answered with the saved link again, found closed, and this runs again.
 */
async function forget(request: NextRequest, userId: string, reply: string) {
  try {
    await forgetIdempotentResponse(request, userId, reply);
  } catch (err) {
    console.error("[checkout] could not forget a withheld reply", err);
  }
}

async function savedCheckout(
  id: string,
): Promise<CheckoutMade & { status: string | null }> {
  try {
    const session = await stripe.checkout.sessions.retrieve(id);
    return {
      id,
      status: session.status,
      workspaceId: session.metadata?.workspaceId ?? null,
    };
  } catch (err) {
    if ((err as { code?: unknown } | null)?.code !== "resource_missing") throw err;
    return { id, status: "expired" };
  }
}

function linkClosed(request: NextRequest): NextResponse {
  return apiError(request, {
    code: "CONFLICT",
    message:
      "That payment link has closed. Try again to start a new checkout. Nothing was charged.",
    status: 409,
  });
}

/** The payment link in a checkout reply, or null when it carries none. */
function paymentLink(reply: string): { sessionId: string } | null {
  let body: { url?: unknown; sessionId?: unknown } | null;
  try {
    body = JSON.parse(reply);
  } catch {
    return null;
  }
  return body?.url && typeof body.sessionId === "string"
    ? { sessionId: body.sessionId }
    : null;
}
