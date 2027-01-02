import { createHash } from "node:crypto";
import { refuseNonOwner } from "@/lib/billing/require-billing-owner";
import { NextRequest, NextResponse } from "next/server";
import { getServerSession } from "next-auth";
import { authOptions } from "@/lib/auth";
import type Stripe from "stripe";
import { stripe } from "@/lib/stripe";
import { prisma } from "@/lib/prisma";
import { PRICING_CONFIG } from "@/lib/pricing";
import { applyRateLimit } from "@/lib/rate-limiter";
import { getIdempotencyKey, withIdempotency } from "@/lib/idempotency";
import { apiError, fromException } from "@/lib/api-errors";
import { rejectIfIOSCapacitor } from "@/lib/ios-billing-guard";
import { getAppUrl } from "@/lib/app-url";
import { getWorkspaceForUser } from "@/lib/workspace/provider-connections";
import { getRecurringAddon } from "@/lib/billing/addon-registry";
import { TECHNICIAN_SEATS_MAX_PER_CHECKOUT } from "@/lib/billing/technician-seats-addon";
import {
  foundingTrialAddonBlock,
  foundingTrialGrantInProgress,
} from "@/lib/billing/founding-trial-grant";
import { checkoutOutsideGrant } from "@/lib/billing/founding-trial-checkout-guard";
import { CHECKOUT_CANCEL_PATH } from "@/lib/billing/checkout-presentation";
import {
  parseAddonCheckoutReturn,
  seatReturnUrls,
} from "@/lib/billing/checkout-return";
import {
  oneSeatOrderAtATime,
  SEAT_ORDER_STRIPE_LIMITS,
  type SeatOrderHold,
} from "@/lib/billing/seat-order-hold";
import {
  seatWorkspaceFor,
  technicianSeatUsage,
} from "@/lib/billing/technician-seats";
import {
  addonFeatureLive,
  planAllowsAddonPurchase,
} from "@/lib/billing/addon-access";
import {
  CHECKOUT_NO_WORKSPACE_MESSAGE,
  addonCheckoutHasWorkspace,
} from "@/lib/billing/addon-checkout-workspace";
import {
  applyRecurringAddonSubscription,
  openSeatSubscription,
  syncRecurringAddonsFromStripe,
} from "@/lib/billing/fulfill-recurring-addon";
import { ensureWorkspaceForUser } from "@/lib/workspace/provision";
import { stripeCustomerFor } from "@/lib/billing/stripe-customer";
import { reportError } from "@/lib/observability";
import { track } from "@/lib/analytics/track";

const FOUNDING_TRIAL_BLOCK_MESSAGE = {
  held_free:
    "This add-on is included free in your Founding Trial, so there is nothing to buy.",
  grant_in_progress:
    "Your Founding Trial is being set up, and add-ons are included free. Check again in a few minutes. Nothing was charged.",
} as const;

function foundingTrialBlocked(
  request: NextRequest,
  block: keyof typeof FOUNDING_TRIAL_BLOCK_MESSAGE,
) {
  const response = apiError(request, {
    code: "CONFLICT",
    message: FOUNDING_TRIAL_BLOCK_MESSAGE[block],
    status: 409,
  });
  // A grant in progress ends within minutes, so a retry with the same key must
  // be checked again rather than answered from the saved reply.
  if (block === "grant_in_progress") {
    response.headers.set("X-RestoreAssist-Idempotency-No-Cache", "true");
  }
  return response;
}

/** Not saved against the key: this same order may be the one going through. */
function seatOrderGoingThrough(request: NextRequest) {
  const response = apiError(request, {
    code: "CONFLICT",
    message:
      "A seat order for your business is still going through. Wait a few minutes, then check the number of seats before you try again.",
    status: 409,
  });
  response.headers.set("X-RestoreAssist-Idempotency-No-Cache", "true");
  return response;
}

export async function POST(request: NextRequest) {
  // RA-1842 Path B — fail-closed for iOS Capacitor.
  const iosBlocked = rejectIfIOSCapacitor(request);
  if (iosBlocked) return iosBlocked;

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


  // Rate limit: 10 addon purchases per 15 minutes per user
  const rateLimited = await applyRateLimit(request, {
    maxRequests: 10,
    prefix: "addon-checkout",
    key: userId,
  });
  if (rateLimited) return rateLimited;

  // RA-1266: idempotency prevents duplicate addon purchases + stranded
  // Stripe sessions on client retry.
  const reportPack = await isReportPackRequest(request);
  const checkout = (made: (sessionId: string) => void) => withIdempotency(request, userId, async (rawBody) => {
    try {
      // RA-6967/6968: build success/cancel URLs from a trusted base, never
      // from the attacker-influencable Origin/Host request headers (which
      // could redirect the buyer to a phishing origin after payment).
      const baseUrl = getAppUrl();

      let parsedBody: {
        addonKey?: string;
        quantity?: number;
        expectedSeats?: unknown;
        seatTotal?: unknown;
        expectedUsed?: unknown;
        returnTo?: unknown;
        addingTechnician?: unknown;
      } = {};
      try {
        const raw: unknown = rawBody ? JSON.parse(rawBody) : {};
        if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
          return apiError(request, {
            code: "VALIDATION",
            message: "Request body must be a JSON object",
            status: 400,
          });
        }
        parsedBody = raw as typeof parsedBody;
      } catch {
        return apiError(request, {
          code: "VALIDATION",
          message: "Invalid JSON body",
          status: 400,
        });
      }
      const { addonKey } = parsedBody;

      const checkoutReturn = parseAddonCheckoutReturn(parsedBody.returnTo);
      if (!checkoutReturn.ok) {
        return apiError(request, {
          code: "VALIDATION",
          message: "Unknown return target",
          status: 400,
        });
      }

      if (!addonKey || typeof addonKey !== "string") {
        return apiError(request, {
          code: "VALIDATION",
          message: "Add-on key is required",
          status: 400,
        });
      }

      // RA-8271: the seat count the buyer's page last showed. When present, a
      // seat is added only while Stripe still holds that count (see the
      // in-place raise below). Optional: callers that omit it keep today's
      // behaviour.
      const expectedSeats = parsedBody.expectedSeats;
      // How many seats the button said the business would have afterwards. With it,
      // the order is only made if the server still works out the same number.
      const seatTotal = parsedBody.seatTotal;
      if (
        seatTotal !== undefined &&
        !(typeof seatTotal === "number" && Number.isSafeInteger(seatTotal) && seatTotal >= 1)
      ) {
        return apiError(request, {
          code: "VALIDATION",
          message: "Seat total must be a whole number of 1 or more",
          status: 400,
        });
      }
      if (
        expectedSeats !== undefined &&
        !(
          typeof expectedSeats === "number" &&
          Number.isSafeInteger(expectedSeats) &&
          expectedSeats >= 0
        )
      ) {
        return apiError(request, {
          code: "VALIDATION",
          message: "Expected seat count must be a whole number of 0 or more",
          status: 400,
        });
      }

      const expectedUsed = parsedBody.expectedUsed;
      if (
        expectedUsed !== undefined &&
        !(typeof expectedUsed === "number" && Number.isSafeInteger(expectedUsed) && expectedUsed >= 0)
      ) {
        return apiError(request, {
          code: "VALIDATION",
          message: "Expected seats in use must be a whole number of 0 or more",
          status: 400,
        });
      }

      // RA-6920 B0 — recurring subscription add-ons (floor-plan underlay and,
      // in later phases, SERVICE_CRM / VOICE / BOOKKEEPING / PAYMENTS) are
      // data-driven via the registry. A registry hit is priced inline below in
      // subscription mode; it is not in the PRICING_CONFIG.addons one-time
      // catalog, so branch it around that validation.
      const recurringAddon = getRecurringAddon(addonKey);

      // Validate the one-time add-on key (recurring add-ons are priced below).
      const addon =
        recurringAddon || !Object.hasOwn(PRICING_CONFIG.addons, addonKey)
          ? undefined
          : PRICING_CONFIG.addons[addonKey as keyof typeof PRICING_CONFIG.addons];
      if (!recurringAddon && !addon) {
        return apiError(request, {
          code: "VALIDATION",
          message: "Invalid add-on",
          status: 400,
        });
      }

      // RA-8845: never take money for a pack whose feature cannot work. The
      // Add-ons card asks the same function, so a stale tab or a direct
      // request cannot buy what the card no longer offers.
      if (recurringAddon && !addonFeatureLive(recurringAddon.sku)) {
        return apiError(request, {
          code: "FEATURE_UNAVAILABLE",
          message: "This pack is not available yet.",
          status: 409,
        });
      }

      // Check if user has active subscription
      const user = await prisma.user.findUnique({
        where: { id: userId },
        select: {
          role: true,
          organizationId: true,
          trialEndsAt: true,
          subscriptionStatus: true,
          stripeCustomerId: true,
          subscriptionId: true,
        },
      });

      if (!user) {
        return apiError(request, {
          code: "NOT_FOUND",
          message: "User not found",
          status: 404,
        });
      }

      // A technician seat can be bought during a current trial: the free seat
      // ends on day 15, well before the trial does. Every other add-on, and an
      // expired trial, still takes the plan first.
      // RA-8466: one owner for this rule, shared with the Field Add-Ons labels.
      const plan = planAllowsAddonPurchase(
        !!getRecurringAddon(addonKey)?.perSeat,
        user.subscriptionStatus,
        user.trialEndsAt,
      );
      if (!plan.allowed) {
        // Preserve upgradeRequired flag for client UX
        return NextResponse.json(
          {
            error: "Active subscription required to purchase add-ons",
            upgradeRequired: true,
          },
          { status: 403 },
        );
      }

      // refuseNonOwner deliberately passes someone in no organisation, which a
      // removed technician is. Seats belong to a business, so the database role
      // decides before a workspace or a Stripe customer can come into being.
      if (recurringAddon?.perSeat && user.role !== "ADMIN") {
        return apiError(request, {
          code: "FORBIDDEN",
          message:
            "Billing is managed by your business owner. Ask them to make this change.",
          status: 403,
        });
      }

      // RA-8665: refuse before a Stripe customer is created when checkout
      // would find no workspace to file this purchase on. The catalogue asks
      // the same function, so a card never offers what this refuses.
      if (
        recurringAddon &&
        !(await addonCheckoutHasWorkspace(userId, !!recurringAddon.perSeat))
      ) {
        return apiError(request, {
          code: "NOT_FOUND",
          message: CHECKOUT_NO_WORKSPACE_MESSAGE,
          status: 404,
        });
      }

      // The buyer's Stripe customer, created only once nothing is left to refuse.
      const ensureCustomer = async (): Promise<string | NextResponse> => {
        try {
          return await stripeCustomerFor(userId, {
            email: session.user.email!,
            name: session.user.name || undefined,
          });
        } catch (stripeError) {
          return fromException(request, stripeError, {
            stage: "stripe-customer-create",
          });
        }
      };

      // RA-6920 B0 — recurring subscription checkout, built entirely from the
      // registry descriptor (no per-SKU branch). Priced inline (subscription
      // price_data) so no pre-created Stripe product/price is needed. The
      // subscription is stamped with the workspace id + SKU + the descriptor's
      // metadata marker so the webhook can toggle the FeatureEntitlement on
      // lifecycle.
      if (recurringAddon) {
        // Seats must land on the workspace the seat count reads, or a business
        // pays and the invite still refuses. Never a membership elsewhere.
        let workspace: { id: string } | null;
        if (recurringAddon.perSeat) {
          await ensureWorkspaceForUser(userId);
          workspace = await seatWorkspaceFor(prisma, userId);
        } else {
          workspace = await getWorkspaceForUser(userId);
        }
        if (!workspace) {
          // Backstop: the pre-check above should already have refused.
          return apiError(request, {
            code: "NOT_FOUND",
            message: CHECKOUT_NO_WORKSPACE_MESSAGE,
            status: 404,
          });
        }

        // RA-7721 — a Founding Trial business already has this add-on free.
        // Selling it would bill for something included, and the resulting
        // subscription is kept off the complimentary row anyway.
        // While a grant is being checked, nothing is sold either.
        const block = await foundingTrialAddonBlock(
          prisma,
          workspace.id,
          recurringAddon.sku,
        );
        if (block) {
          return foundingTrialBlocked(request, block);
        }

        // RA-6920 B6 — quantity-based (per-seat) add-ons accept a buyer-supplied
        // seat count; every flat add-on stays at quantity 1. Validate the seat
        // count at this system boundary before it reaches Stripe.
        let quantity = 1;
        if (recurringAddon.perSeat) {
          const requested =
            parsedBody.quantity === undefined ? 1 : parsedBody.quantity;
          if (
            !Number.isInteger(requested) ||
            requested < 1 ||
            requested > TECHNICIAN_SEATS_MAX_PER_CHECKOUT
          ) {
            return apiError(request, {
              code: "VALIDATION",
              message: `Seat quantity must be a whole number between 1 and ${TECHNICIAN_SEATS_MAX_PER_CHECKOUT}`,
              status: 400,
            });
          }
          // A page from before the button named a total can't say what it is
          // buying, so nothing is sold to it.
          if (seatTotal === undefined) {
            return apiError(request, {
              code: "CONFLICT",
              message:
                "This page is out of date. Nothing was charged. Refresh the page, check the number of seats, then try again.",
              status: 409,
            });
          }
        }
        if (recurringAddon.perSeat && !user.organizationId) {
          return apiError(request, {
            code: "CONFLICT",
            message:
              "Technician seats belong to a business, and this account has none yet. Nothing was charged.",
            status: 409,
          });
        }
        const workspaceId = workspace.id;

        // Everything from here on counts, charges or opens a link, so seats do it
        // inside the owner's one hold.
        const sell = async (hold?: SeatOrderHold): Promise<NextResponse> => {
          const customerId = await ensureCustomer();
          if (typeof customerId !== "string") return customerId;

          const addingTechnician = parsedBody.addingTechnician === true;
          /**
           * The team, a payment or another tab can change the number after the button
           * was drawn, so the button's number is never trusted: the seats held, the seats
           * in use and the total must all still be what the page showed. Returns the
           * seats to add, or null if they are not.
           */
          const agreedOrder = async (held: number): Promise<number | null> => {
            const usage = user.organizationId
              ? await technicianSeatUsage(prisma, user.organizationId)
              : null;
            if (!usage) return null;
            const add = addingTechnician ? usage.buyForInvite : usage.buy;
            const agrees =
              usage.purchased === held &&
              (expectedSeats === undefined || expectedSeats === held) &&
              (expectedUsed === undefined || expectedUsed === usage.used) &&
              add > 0 &&
              held + add === seatTotal;
            return agrees ? add : null;
          };
          const orderChanged = () =>
            apiError(request, {
              code: "CONFLICT",
              message:
                "Your team or your seats changed since this page was loaded. Nothing was charged. Check the number of seats, then try again.",
              status: 409,
            });

          const seatsUnsettled = () =>
            apiError(request, {
              code: "PAYMENT_REQUIRED",
              message:
                "Your technician seat subscription has an unpaid invoice. Update your payment details in Subscription settings, then add seats.",
              status: 402,
            });

          // J-09: one seat subscription per business. The entitlement row holds
          // a single subscription id and seat count, so a second checkout would
          // bill both subscriptions while the row kept only the newer quantity.
          // When seats are already active, raise that subscription's quantity
          // instead; Stripe prorates the difference on the existing card.
          if (hold) {
            // A paid subscription the row missed (late webhook, closed tab) must
            // take the in-place path below, not bill a second subscription. If
            // Stripe can't answer, the outer catch stops the purchase.
            await syncRecurringAddonsFromStripe(customerId);
            const existingSeats = await prisma.featureEntitlement.findUnique({
              where: {
                workspaceId_sku: {
                  workspaceId,
                  sku: recurringAddon.sku,
                },
              },
              select: { active: true, stripeSubscriptionId: true },
            });
            if (existingSeats?.stripeSubscriptionId) {
              const seatSubscriptionId = existingSeats.stripeSubscriptionId;
              try {
                const seatSubscription = await stripe.subscriptions
                  .retrieve(seatSubscriptionId)
                  .catch((error) => {
                    // One Stripe no longer has is over, as the row's writer reads it.
                    if ((error as { code?: string }).code !== "resource_missing") throw error;
                    return { id: seatSubscriptionId, status: "canceled", items: { data: [] } } as unknown as Stripe.Subscription;
                  });
                // Decide on Stripe's status, not the row: the row can lag a
                // webhook, and past_due marks it inactive while Stripe still
                // bills. Only a finished subscription may be replaced by a new
                // Checkout; one that can still charge must be settled first, or
                // the business would pay for two seat subscriptions again.
                const live =
                  seatSubscription.status === "active" ||
                  seatSubscription.status === "trialing";
                const finished =
                  seatSubscription.status === "canceled" ||
                  seatSubscription.status === "incomplete_expired";
                if (!live && !finished) {
                  return seatsUnsettled();
                }
                const item = seatSubscription.items.data[0];
                if (live && !item)
                  throw new Error("Seat subscription has no line item");
                if (live && item) {
                  const current = item.quantity ?? 0;
                  // Stripe keeps the last order's name beside its seats. A retry of
                  // that order, its own reply or record lost, is told it went through.
                  const requestKey = getIdempotencyKey(request);
                  const orderName =
                    requestKey.ok && requestKey.key
                      ? createHash("sha256").update(requestKey.key).digest("hex")
                      : null;
                  if (orderName && seatSubscription.metadata?.lastSeatOrder === orderName) {
                    return NextResponse.json(
                      // What that order brought them to; a later one may have moved it since.
                      { updated: true, seats: seatTotal },
                      { headers: { "Idempotent-Replayed": "true" } },
                    );
                  }
                  // RA-8271: a repeated press (its first reply lost, sent again
                  // with a new Idempotency-Key) still carries the count the buyer
                  // saw before the first seat was added. Stripe already holds
                  // more, so nothing is charged and the buyer is told the count.
                  if (expectedSeats !== undefined && current !== expectedSeats) {
                    return apiError(request, {
                      code: "CONFLICT",
                      message: `Your business already has ${current} field technician seat${current === 1 ? "" : "s"}, so this press added none. An earlier press may already be in that number. Check the count, then add another seat if you still need one.`,
                      status: 409,
                    });
                  }
                  // This charges the card straight away, so there is no link to
                  // withhold afterwards. Ask again just before it.
                  if (await foundingTrialGrantInProgress(prisma, userId, [workspaceId])) {
                    return foundingTrialBlocked(request, "grant_in_progress");
                  }
                  const add = await agreedOrder(current);
                  if (add === null) return orderChanged();
                  const seats = current + add;
                  await hold.charge(() =>
                    stripe.subscriptions.update(
                      seatSubscription.id,
                      {
                        items: [{ id: item.id, quantity: seats }],
                        proration_behavior: "create_prorations",
                        ...(orderName ? { metadata: { lastSeatOrder: orderName } } : {}),
                      },
                      {
                        ...SEAT_ORDER_STRIPE_LIMITS,
                        ...(requestKey.ok && requestKey.key
                          ? { idempotencyKey: `addon-seats:${userId}:${requestKey.key}` }
                          : {}),
                      },
                    ),
                  );
                  // The customer.subscription.updated webhook writes the same count;
                  // write it now so the new seat is usable without waiting for it.
                  // Stripe has already moved the money, so a failure here must not
                  // answer as retryable: a retry would buy another seat. The webhook
                  // and the reconcile job heal the row. The shared writer asks Stripe
                  // again, so a newer count is never replaced by this order's.
                  try {
                    await applyRecurringAddonSubscription(seatSubscription);
                  } catch (localWriteError) {
                    reportError(localWriteError, {
                      route: "/api/addons/checkout",
                      stage: "seat-row-write-after-stripe-raise",
                      userId,
                      workspaceId,
                      stripeSubscriptionId: seatSubscription.id,
                    });
                  }
                  await track(userId, "seat_granted", {
                    workspaceId,
                    seats,
                  });
                  return NextResponse.json({ updated: true, seats });
                }
                // That subscription is over, so a new one may be sold below.
              } catch (stripeError) {
                return fromException(request, stripeError, {
                  stage: "stripe-seat-quantity-update",
                  context: {
                    userId,
                    workspaceId,
                    stripeSubscriptionId: existingSeats.stripeSubscriptionId,
                  },
                });
              }
            }
          }

          try {
            if (hold) {
              const add = await agreedOrder(0);
              if (add === null) return orderChanged();
              quantity = add;
            }

            // Two open seat sessions could both complete and bill two
            // subscriptions, and this flow sends owners back and forth to Stripe.
            if (recurringAddon.perSeat) {
              // A later order may have opened the link this would close.
              await hold?.renew();
              const open = await stripe.checkout.sessions.list({
                customer: customerId,
                status: "open",
                limit: 100,
              });
              for (const stale of open.data) {
                if (stale.metadata?.sku === recurringAddon.sku) {
                  await stripe.checkout.sessions.expire(stale.id);
                }
              }
              // One paid since the count was read is in neither list. No other link
              // can be paid now, so this count is the one the order is made against.
              await syncRecurringAddonsFromStripe(customerId);
              if ((await agreedOrder(0)) !== quantity) return orderChanged();
              // One that is unpaid counts as no seats, but it can still charge. A paid
              // one the count has not caught up with isn't a debt.
              const other = await openSeatSubscription(customerId, workspaceId);
              if (other) return other === "unpaid" ? seatsUnsettled() : orderChanged();
              await hold?.renew();
            }

            const returnUrls = seatReturnUrls(
              baseUrl,
              addonKey,
              checkoutReturn.target,
            );
            const checkoutSession = await stripe.checkout.sessions.create({
              mode: "subscription",
              payment_method_types: ["card"],
              customer: customerId,
              line_items: [
                {
                  price_data: {
                    currency: recurringAddon.currency.toLowerCase(),
                    unit_amount: Math.round(recurringAddon.amount * 100),
                    // GST-inclusive (AU convention) — Stripe Tax breaks out the
                    // 10% GST component rather than adding it on top of the price.
                    tax_behavior: "inclusive" as const,
                    recurring: { interval: recurringAddon.interval },
                    product_data: {
                      name: recurringAddon.name,
                      metadata: {
                        sku: recurringAddon.sku,
                        addonKey,
                      },
                    },
                  },
                  quantity,
                },
              ],
              success_url: returnUrls.successUrl,
              cancel_url: returnUrls.cancelUrl,
              // Propagates onto the created Subscription so the webhook's
              // customer.subscription.* handlers can identify this add-on and
              // toggle the entitlement without touching the base-plan fields.
              subscription_data: {
                metadata: {
                  type: recurringAddon.subscriptionType,
                  sku: recurringAddon.sku,
                  workspaceId,
                  userId: userId,
                },
              },
              metadata: {
                userId: userId,
                addonKey: addonKey,
                sku: recurringAddon.sku,
                workspaceId,
                type: "addon_subscription",
              },
              // AU GST compliance — same as the one-time path.
              automatic_tax: { enabled: true },
              tax_id_collection: { enabled: true },
              customer_update: { name: "auto", address: "auto" },
            }, hold ? SEAT_ORDER_STRIPE_LIMITS : undefined);
            made(checkoutSession.id);

            // RA-7721 — a Founding Trial grant may have started or landed while
            // this request was between the check above and here. Check again now
            // the session exists: if so, the link is never handed out, so nobody
            // can pay it. A session created before the grant took its hold is
            // found by the grant's own second Stripe check instead.
            const blockNow = await foundingTrialAddonBlock(
              prisma,
              workspaceId,
              recurringAddon.sku,
            );
            if (blockNow) {
              return foundingTrialBlocked(request, blockNow);
            }

            if (recurringAddon.perSeat) {
              // Two clicks can both pass the list above, and different clicks carry
              // different idempotency keys. Each request lists again now its session
              // exists, so at least one sees the other, and both keep the newest.
              // Exactly one link stays payable. The loser never takes the winner's
              // link: it may be for a different seat count, so it asks for a retry.
              const open = await stripe.checkout.sessions.list({
                customer: customerId,
                status: "open",
                limit: 100,
              });
              const rivals = open.data.filter(
                (other) =>
                  other.metadata?.sku === recurringAddon.sku &&
                  other.id !== checkoutSession.id,
              );
              const payable = [checkoutSession, ...rivals].reduce((newest, other) =>
                other.created > newest.created ||
                (other.created === newest.created && other.id > newest.id)
                  ? other
                  : newest,
              );
              // This request's own session, if it lost, is closed by the guard.
              for (const other of rivals) {
                if (other.id !== payable.id) {
                  await stripe.checkout.sessions.expire(other.id);
                }
              }
              if (payable.id !== checkoutSession.id) {
                return apiError(request, {
                  code: "CONFLICT",
                  message:
                    "Another seat checkout has just started for this business. Please try again.",
                  status: 409,
                });
              }
              await track(userId, "seat_checkout_started", {
                workspaceId,
                stripeSessionId: checkoutSession.id,
              });
            }

            return NextResponse.json({
              sessionId: checkoutSession.id,
              url: checkoutSession.url,
            });
          } catch (stripeError) {
            return fromException(request, stripeError, {
              stage: "stripe-checkout-create",
              context: { userId, workspaceId },
            });
          }
        };
        if (!recurringAddon.perSeat) return sell();
        const answer = await oneSeatOrderAtATime(prisma, userId, sell);
        return answer ?? seatOrderGoingThrough(request);
      }

      // One-time report-pack path — `addon` is guaranteed defined here (the
      // floorplan branch returned above and non-floorplan keys were validated).
      if (!addon) {
        return apiError(request, {
          code: "VALIDATION",
          message: "Invalid add-on",
          status: 400,
        });
      }

      const customerId = await ensureCustomer();
      if (typeof customerId !== "string") return customerId;

      // Create one-time payment checkout session for add-on
      try {
        const checkoutSession = await stripe.checkout.sessions.create({
          mode: "payment", // One-time payment, not subscription
          payment_method_types: ["card"],
          customer: customerId,
          // RA-6967 — price the add-on inline instead of creating a new
          // Stripe Price object on every checkout (that leaked an unbounded
          // number of one-off Prices into the account). Mirrors the
          // checkout-lifetime inline price_data pattern.
          line_items: [
            {
              price_data: {
                currency: addon.currency.toLowerCase(),
                unit_amount: Math.round(addon.amount * 100), // Convert to cents
                // RA-6791 — addon prices are GST-inclusive (AU convention), so
                // Stripe Tax breaks out the 10 % GST component rather than
                // adding it on top of the displayed amount.
                tax_behavior: "inclusive" as const,
                product_data: {
                  name: addon.name,
                  metadata: {
                    description: addon.description,
                    addonKey: addonKey,
                    reportLimit: addon.reportLimit.toString(),
                  },
                },
              },
              quantity: 1,
            },
          ],
          success_url: `${baseUrl}/dashboard/success?addon=${addonKey}&session_id={CHECKOUT_SESSION_ID}`,
          cancel_url: `${baseUrl}${CHECKOUT_CANCEL_PATH}`,
          metadata: {
            userId: userId,
            addonKey: addonKey,
            addonReports: addon.reportLimit.toString(),
            type: "addon",
          },
          // RA-6791 — AU GST compliance for one-time addon purchases. Stripe
          // Tax auto-applies 10 % GST; tax_id_collection captures the buyer's
          // ABN for input-credit claims and an ATO-compliant tax invoice.
          // customer_update lets automatic_tax read the saved name/address.
          automatic_tax: { enabled: true },
          tax_id_collection: { enabled: true },
          customer_update: { name: "auto", address: "auto" },
          payment_intent_data: {
            metadata: {
              userId: userId,
              addonKey: addonKey,
              addonReports: addon.reportLimit.toString(),
              type: "addon",
            },
          },
        });

        // Preserve rich Stripe success payload (sessionId, url)
        return NextResponse.json({
          sessionId: checkoutSession.id,
          url: checkoutSession.url,
        });
      } catch (stripeError) {
        return fromException(request, stripeError, {
          stage: "stripe-checkout-create",
        });
      }
    } catch (err) {
      return fromException(request, err, { stage: "checkout" });
    }
  });

  // While a Founding Trial grant is being checked, no add-on is sold. Report
  // packs are: a grant never gives those, so there is nothing to clash with.
  if (reportPack) return checkout(() => {});

  // An add-on is bought for one business, which a member may not own.
  let workspaceId: string | null;
  try {
    workspaceId = (await getWorkspaceForUser(userId))?.id ?? null;
  } catch (err) {
    return fromException(request, err, { stage: "checkout" });
  }
  return checkoutOutsideGrant(
    request,
    { userId, workspaceId },
    "checkout",
    () => foundingTrialBlocked(request, "grant_in_progress"),
    checkout,
  );
}

/** Reads a copy of the body: the checkout itself still reads the original. */
async function isReportPackRequest(request: NextRequest): Promise<boolean> {
  const body: unknown = await request
    .clone()
    .json()
    .catch(() => null);
  const addonKey = (body as { addonKey?: unknown } | null)?.addonKey;
  return (
    typeof addonKey === "string" &&
    !getRecurringAddon(addonKey) &&
    Object.hasOwn(PRICING_CONFIG.addons, addonKey)
  );
}
