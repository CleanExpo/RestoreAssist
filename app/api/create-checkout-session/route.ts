import { refuseNonOwner } from "@/lib/billing/require-billing-owner";
import { getRecurringAddonBySubscriptionType } from "@/lib/billing/addon-registry";
import {
  parseCheckoutReturn,
  planReturnUrls,
} from "@/lib/billing/checkout-return";
import { NextRequest, NextResponse } from "next/server";
import { getServerSession } from "next-auth";
import { authOptions } from "@/lib/auth";
import { validateCsrf } from "@/lib/csrf";
import type Stripe from "stripe";
import { stripe } from "@/lib/stripe";
import { prisma } from "@/lib/prisma";
import { applyRateLimit } from "@/lib/rate-limiter";
import { withIdempotency } from "@/lib/idempotency";
import { rejectIfIOSCapacitor } from "@/lib/ios-billing-guard";
import { apiError, fromException } from "@/lib/api-errors";
import { PRICING_CONFIG } from "@/lib/pricing";
import { checkoutOutsideGrant } from "@/lib/billing/founding-trial-checkout-guard";
import {
  foundingTrialGrantInProgress,
  ownerHasFoundingTrial,
} from "@/lib/billing/founding-trial-grant";
import {
  assertCatalogPrice,
  billingCountryFromOrg,
  customerPreferredLocaleForCountry,
  monthlyCheckoutPresentation,
  productStatementDescriptorPatch,
} from "@/lib/billing/checkout-presentation";

// Client bundles cannot read STRIPE_PRICE_* (non-NEXT_PUBLIC). pricing.ts
// therefore falls back to this placeholder in the browser; never treat it as a
// real Stripe price id on the server.
const CLIENT_PRICE_PLACEHOLDER = "MONTHLY_PLAN";

function configuredMonthlyPriceId(): string | null {
  const id = PRICING_CONFIG.prices.monthly;
  // Empty / missing only — tests intentionally use the "MONTHLY_PLAN"
  // placeholder when STRIPE_PRICE_MONTHLY is unset. Production must set a
  // real price_… id; Stripe rejects the placeholder at session create.
  if (!id) return null;
  return id;
}

/**
 * R3 — server-authoritative price resolution.
 *
 * Clients should send `{ plan: "monthly" }` (safe in browser bundles). A
 * legacy `priceId` is accepted only when it matches the configured Stripe
 * price, or when it is the known client placeholder (mapped to the server
 * env price). Arbitrary Stripe price ids are rejected.
 */
function resolveCheckoutPriceId(body: {
  priceId?: string;
  plan?: string;
}): { priceId: string } | { error: string } {
  const monthly = configuredMonthlyPriceId();
  if (!monthly) {
    return {
      error:
        "Billing is not configured (STRIPE_PRICE_MONTHLY). Set a real Stripe price id.",
    };
  }

  const planOk = body.plan === undefined || body.plan === "monthly";
  const priceOk =
    body.priceId === undefined ||
    body.priceId === monthly ||
    // Historical client bug: browser sent pricing.ts fallback string.
    body.priceId === CLIENT_PRICE_PLACEHOLDER;
  if (!planOk || !priceOk) return { error: "Unknown or unsupported plan" };

  // Single-catalog default — server picks the only sellable SKU.
  return { priceId: monthly };
}

/**
 * Stripe returns a cryptic 500-shaped failure when STRIPE_PRICE_MONTHLY is a
 * live-mode price used with a test secret (or vice versa / wrong account).
 * Map that to a clear 400 so operators fix env instead of chasing app bugs.
 */
function stripePriceConfigError(
  request: NextRequest,
  error: unknown,
): NextResponse | null {
  const message =
    typeof error === "object" &&
    error !== null &&
    "message" in error &&
    typeof (error as { message: unknown }).message === "string"
      ? (error as { message: string }).message
      : "";

  if (
    !/No such price/i.test(message) &&
    !/similar object exists in (live|test) mode/i.test(message)
  ) {
    return null;
  }

  return apiError(request, {
    code: "VALIDATION",
    message:
      "Billing is misconfigured: STRIPE_PRICE_MONTHLY does not match this Stripe account/mode (test vs live). Use a price_… id created in the same mode as STRIPE_SECRET_KEY.",
    status: 400,
    err: error,
    stage: "create-checkout-session",
    context: { reason: "stripe_price_mode_mismatch" },
  });
}

export async function POST(request: NextRequest) {
  // RA-1842 Path B — Apple guideline 3.1.1 compliance. iOS Capacitor
  // shell sends X-Capacitor-Platform: ios on every same-origin fetch;
  // reject with 403 before any Stripe call.
  const iosBlocked = rejectIfIOSCapacitor(request);
  if (iosBlocked) return iosBlocked;

  const csrfError = validateCsrf(request);
  if (csrfError) return csrfError;

  const session = await getServerSession(authOptions);

  if (!session?.user?.id) {
    return apiError(request, {
      code: "UNAUTHORIZED",
      message: "Unauthorized",
      status: 401,
    });
  }
  const userId = session.user.id;
  const notOwner = await refuseNonOwner(request, userId);
  if (notOwner) return notOwner;


  const rateLimited = await applyRateLimit(request, {
    maxRequests: 10,
    prefix: "checkout",
    key: userId,
  });
  if (rateLimited) return rateLimited;

  // RA-1266: subscription checkout — retried POST leaves stranded
  // Stripe sessions and double-bills when the user eventually completes.
  const checkout = (made: (sessionId: string) => void) => withIdempotency(request, userId, async (rawBody) => {
    try {
      // RA-1343: trust only NEXTAUTH_URL (or APP_URL fallback) for Stripe
      // success/cancel URLs. Previously fell back to Host/Origin headers,
      // which on a misconfigured deploy let an attacker supply evil.com as
      // the Host header and receive a Stripe Checkout redirect to a
      // look-alike success page that captures the ?session_id and pivots.
      const baseUrl =
        process.env.NEXTAUTH_URL ||
        process.env.APP_URL ||
        (process.env.NODE_ENV === "production"
          ? "https://restoreassist.app"
          : "http://localhost:3000");

      let parsed: { priceId?: string; plan?: string; returnTo?: unknown } = {};
      try {
        const raw: unknown = rawBody ? JSON.parse(rawBody) : {};
        if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
          return apiError(request, {
            code: "VALIDATION",
            message: "Request body must be a JSON object",
            status: 400,
          });
        }
        parsed = raw as { priceId?: string; plan?: string; returnTo?: unknown };
      } catch {
        return apiError(request, {
          code: "VALIDATION",
          message: "Invalid JSON body",
          status: 400,
        });
      }

      const checkoutReturn = parseCheckoutReturn(parsed.returnTo);
      if (!checkoutReturn.ok) {
        return apiError(request, {
          code: "VALIDATION",
          message: "Unknown return target",
          status: 400,
        });
      }
      const returnUrls = planReturnUrls(baseUrl, checkoutReturn.target);

      const resolved = resolveCheckoutPriceId(parsed);
      if ("error" in resolved) {
        return apiError(request, {
          code: "VALIDATION",
          message: resolved.error,
          status: 400,
        });
      }
      const { priceId } = resolved;

      // RA-7541 — fail closed if the allowlisted Price is not the public
      // $99 AUD catalog (a USD Price is how Checkout showed ~$73.85).
      const stripePrice = await stripe.prices.retrieve(priceId, {
        expand: ["product"],
      });
      const catalog = assertCatalogPrice(stripePrice);
      if (!catalog.ok) {
        return apiError(request, {
          code: "VALIDATION",
          message: catalog.reason,
          status: 400,
          stage: "create-checkout-session",
          context: { reason: "stripe_price_catalog_mismatch" },
        });
      }

      const descriptorPatch = productStatementDescriptorPatch(
        stripePrice.product,
      );
      if (descriptorPatch) {
        try {
          await stripe.products.update(descriptorPatch.id, {
            statement_descriptor: descriptorPatch.statement_descriptor,
          });
        } catch (descriptorErr) {
          console.error(
            "[create-checkout-session] product statement_descriptor update failed (non-fatal):",
            descriptorErr instanceof Error
              ? descriptorErr.message
              : descriptorErr,
          );
        }
      }

      // Get user's Stripe customer ID + org country for AU/NZ presentment.
      const user = await prisma.user.findUnique({
        where: { id: userId },
        select: {
          stripeCustomerId: true,
          subscriptionStatus: true,
          trialEndsAt: true,
          organization: { select: { country: true } },
        },
      });
      const askedAt = Date.now();
      const foundingTrialEnd = await foundingTrialEndFor(userId, user, askedAt);
      const billingCountry = billingCountryFromOrg(
        user?.organization?.country,
      );
      const preferredLocale = customerPreferredLocaleForCountry(billingCountry);
      const presentation = monthlyCheckoutPresentation({
        country: billingCountry,
      });

      let customerId = user?.stripeCustomerId;

      // If no Stripe customer ID exists, create one
      if (!customerId) {
        try {
          const stripeCustomer = await stripe.customers.create({
            email: session.user.email!,
            name: session.user.name || undefined,
            preferred_locales: [preferredLocale],
            address: { country: billingCountry },
            metadata: {
              userId: userId,
            },
          });
          customerId = stripeCustomer.id;

          // Update user with Stripe customer ID
          await prisma.user.update({
            where: { id: userId },
            data: { stripeCustomerId: customerId },
          });
        } catch (stripeError) {
          return apiError(request, {
            code: "UPSTREAM_FAILED",
            message: "Failed to create customer",
            status: 500,
            err: stripeError,
            stage: "create-stripe-customer",
          });
        }
      }

      // R7 / F4 — double-subscription guard. Read Stripe (not the drifted
      // local subscriptionStatus): if the customer already has a plan
      // that can still charge, do NOT create a second one — route them to the
      // billing portal instead. A past due, unpaid, paused or incomplete plan
      // counts: it charges again once it is settled. This covers users
      // whose local status is TRIAL/PAST_DUE but who hold a live Stripe sub.
      // A paid add-on (a technician seat, or one bought before a Founding Trial)
      // is its own subscription, and its owner must still be able to buy the plan.
      // Read every page, or enough add-ons could push the plan out of sight.
      let heldPlan: Stripe.Subscription | undefined;
      let after: string | undefined;
      do {
        const page = await stripe.subscriptions.list({
          customer: customerId,
          status: "all",
          limit: 100,
          ...(after ? { starting_after: after } : {}),
        });
        heldPlan = page.data.find(
          (sub) =>
            sub.status !== "canceled" &&
            sub.status !== "incomplete_expired" &&
            !getRecurringAddonBySubscriptionType(sub.metadata?.type ?? ""),
        );
        after = page.has_more ? page.data.at(-1)?.id : undefined;
      } while (!heldPlan && after);
      if (heldPlan) {
        let portalUrl: string | null = null;
        try {
          const portalSession = await stripe.billingPortal.sessions.create({
            customer: customerId,
            return_url: `${baseUrl}/dashboard/subscription`,
          });
          portalUrl = portalSession.url;
        } catch (portalErr) {
          console.error(
            "[create-checkout-session] portal session create failed (non-fatal):",
            portalErr instanceof Error ? portalErr.message : portalErr,
          );
        }
        const live = heldPlan.status === "active" || heldPlan.status === "trialing";
        return NextResponse.json(
          {
            error: live
              ? "You already have an active subscription."
              : portalUrl
                ? "You already have a plan that isn't active right now. Update it in billing instead of starting a second one."
                : "You already have a plan that isn't active right now, and billing couldn't be opened. Please try again shortly, or contact support.",
            portalRequired: true,
            url: portalUrl,
          },
          {
            status: 409,
            // Not saved for retries: the portal link is short-lived, and the
            // answer changes once the plan is settled.
            headers: { "X-RestoreAssist-Idempotency-No-Cache": "true" },
          },
        );
      }

      // Create Stripe checkout session. The price is a fixed allowlisted id —
      // no dynamic price creation (R3). RA-7541 pins AUD presentment and
      // RestoreAssist branding so Adaptive Pricing / the CARSI account name
      // cannot disagree with the public $99 AUD catalog.
      const checkoutSession = await stripe.checkout.sessions.create({
        mode: "subscription",
        payment_method_types: ["card"],
        customer: customerId,
        ...presentation,
        line_items: [
          {
            price: priceId,
            quantity: 1,
          },
        ],
        success_url: returnUrls.successUrl,
        cancel_url: returnUrls.cancelUrl,
        metadata: {
          userId: userId,
        },
        subscription_data: {
          ...(foundingTrialEnd ? { trial_end: foundingTrialEnd } : {}),
          description: "RestoreAssist Monthly Plan",
          metadata: {
            userId: userId,
          },
        },
        // RA-1351 — AU GST compliance. Stripe Tax auto-applies 10 % GST
        // to AU customers / 15 % to NZ. Plan prices are GST-inclusive,
        // so tax_behavior=inclusive prevents double-charging. ABN
        // collection lets AU business customers claim input credits.
        automatic_tax: { enabled: true },
        tax_id_collection: { enabled: true },
        customer_update: { name: "auto", address: "auto" },
      });
      made(checkoutSession.id);

      // The session's first charge date is fixed at creation. If a grant has
      // started or landed since the date was read, never hand the link out. A
      // session created before a grant took its hold is found by the grant's
      // own second Stripe check instead.
      const grantStarted = await foundingTrialGrantInProgress(prisma, userId);
      const userNow = await prisma.user.findUnique({
        where: { id: userId },
        select: { subscriptionStatus: true, trialEndsAt: true },
      });
      if (
        grantStarted ||
        userNow?.subscriptionStatus !== user?.subscriptionStatus ||
        userNow?.trialEndsAt?.getTime() !== user?.trialEndsAt?.getTime() ||
        (await foundingTrialEndFor(userId, userNow, askedAt)) !== foundingTrialEnd
      ) {
        return trialChanging(request);
      }

      return NextResponse.json({
        sessionId: checkoutSession.id,
        url: checkoutSession.url,
        customerId: customerId,
      });
    } catch (error) {
      const priceConfig = stripePriceConfigError(request, error);
      if (priceConfig) return priceConfig;
      return fromException(request, error, {
        stage: "create-checkout-session",
      });
    }
  });

  // A grant being checked right now is about to move the trial end this
  // checkout would bill from.
  return checkoutOutsideGrant(
    request,
    { userId },
    "create-checkout-session",
    () => trialChanging(request),
    checkout,
  );
}

/** Not saved for retries: the same request succeeds once the trial is settled. */
function trialChanging(request: NextRequest): NextResponse {
  const response = apiError(request, {
    code: "CONFLICT",
    message:
      "Your free trial is being updated. Try again in a few minutes. Nothing was charged.",
    status: 409,
  });
  response.headers.set("X-RestoreAssist-Idempotency-No-Cache", "true");
  return response;
}

// Stripe refuses a trial_end less than 48 hours away. The extra ten minutes
// cover the time between reading the clock and Stripe reading its own.
const STRIPE_MIN_TRIAL_MS = (48 * 60 + 10) * 60 * 1000;

/**
 * Founding Trial customers were promised the base plan free for 90 days, then
 * $99/month (founder decision 02/10/2026). If one subscribes early, the first
 * charge lands when the free days end, not on the upgrade day. In the last 48
 * hours Stripe cannot hold a charge for so short a time, so it lands 48 hours
 * after the checkout link is made instead: up to two more free days, never a charge inside the
 * free ones. Returns the Unix trial_end for Checkout, or null to charge now (not
 * a founding customer, or the free days are over).
 */
async function foundingTrialEndFor(
  userId: string,
  user: { subscriptionStatus: string | null; trialEndsAt: Date | null } | null,
  now: number,
): Promise<number | null> {
  if (user?.subscriptionStatus !== "TRIAL" || !user.trialEndsAt) return null;
  const end = new Date(user.trialEndsAt).getTime();
  if (end <= now) return null;
  return (await ownerHasFoundingTrial(prisma, userId))
    ? Math.floor(Math.max(end, now + STRIPE_MIN_TRIAL_MS) / 1000)
    : null;
}
