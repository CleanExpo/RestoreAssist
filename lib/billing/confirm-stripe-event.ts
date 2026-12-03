import type { NextRequest, NextResponse } from "next/server";
import type Stripe from "stripe";
import { apiError } from "@/lib/api-errors";
import { stripe } from "@/lib/stripe";

/**
 * RA-8860 — the one owner of event confirmation for both Stripe webhooks.
 *
 * After the signature check, the event is retrieved from Stripe by id (as the
 * connected account on the Connect endpoint) and the route acts only on that
 * retrieved copy. A route must not write anything, or start any side effect,
 * before this returns `ok`.
 *
 *   Stripe has no such event (`resource_missing`)  -> 400, refused
 *   any other retrieval failure                    -> 503, Stripe retries
 *   an answer that does not match what was asked   -> 503, Stripe retries
 *
 * "Does not match" includes a different `api_version`: a retrieved event's
 * `data` is rendered at the event's own version and never changes, while a
 * delivered one follows the webhook endpoint's version
 * (docs.stripe.com/webhooks/versioning, docs.stripe.com/api/events/object).
 * Handlers read fields that move between versions, so a copy in another shape
 * is not acted on. Each endpoint's API version must therefore equal the
 * version Stripe stores on the account's events.
 *
 * Stripe keeps events retrievable for 30 days
 * (docs.stripe.com/api/events/retrieve).
 */
export const STRIPE_EVENT_RETRIEVE_OPTIONS = {
  // The SDK default is 80 s; a webhook delivery cannot wait that long.
  timeout: 5_000,
  maxNetworkRetries: 1,
} as const;

export type StripeEventConfirmation =
  | { ok: true; event: Stripe.Event }
  | { ok: false; response: NextResponse };

export async function confirmStripeEvent(
  request: NextRequest,
  delivered: Stripe.Event,
  options: { stage: string; connectedAccountId?: string },
): Promise<StripeEventConfirmation> {
  const { stage, connectedAccountId } = options;
  const context = {
    stripeEventId: delivered.id,
    eventType: delivered.type,
    account: connectedAccountId ?? null,
  };

  const refused = (): StripeEventConfirmation => {
    console.warn("[stripe-event-confirm] event refused", context);
    return {
      ok: false,
      response: apiError(request, {
        code: "VALIDATION",
        message: "Event not found at Stripe",
        status: 400,
        stage,
      }),
    };
  };

  const retryLater = (cause: string): StripeEventConfirmation => ({
    ok: false,
    response: apiError(request, {
      code: "UPSTREAM_FAILED",
      message: "Event could not be confirmed with Stripe",
      status: 503,
      // A fresh Error: only the failure's classification is logged, never
      // Stripe's message text, which can echo request details.
      err: new Error(`Stripe event confirmation failed: ${cause}`),
      stage,
      context,
    }),
  });

  // Without an id there is nothing to ask for (and an empty id would address
  // the list endpoint).
  if (typeof delivered.id !== "string" || delivered.id === "") return refused();

  let retrieved: Stripe.Event;
  try {
    retrieved = await stripe.events.retrieve(delivered.id, undefined, {
      ...STRIPE_EVENT_RETRIEVE_OPTIONS,
      ...(connectedAccountId ? { stripeAccount: connectedAccountId } : {}),
    });
  } catch (err: unknown) {
    const { type, code, statusCode } = (err ?? {}) as {
      type?: string;
      code?: string;
      statusCode?: number;
    };
    if (code === "resource_missing") return refused();
    return retryLater(
      `type=${type ?? "unknown"} code=${code ?? "none"} status=${statusCode ?? "none"}`,
    );
  }

  if (retrieved?.id !== delivered.id) {
    return retryLater("the answer is not the requested event");
  }
  if (
    connectedAccountId &&
    retrieved.account &&
    retrieved.account !== connectedAccountId
  ) {
    return retryLater("the answer names another connected account");
  }
  if ((retrieved.api_version ?? null) !== (delivered.api_version ?? null)) {
    return retryLater(
      `API version differs (delivered ${delivered.api_version ?? "none"}, retrieved ${retrieved.api_version ?? "none"})`,
    );
  }

  return {
    ok: true,
    event: connectedAccountId
      ? ({ ...retrieved, account: connectedAccountId } as Stripe.Event)
      : retrieved,
  };
}
