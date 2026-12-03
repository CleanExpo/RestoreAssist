/**
 * RA-8860 — the shared event confirmation rule: what is asked of Stripe, and
 * what each outcome means to the caller.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";
import type Stripe from "stripe";

const retrieve = vi.hoisted(() => vi.fn());
vi.mock("@/lib/stripe", () => ({ stripe: { events: { retrieve } } }));

import { confirmStripeEvent } from "../confirm-stripe-event";

const request = new NextRequest("http://localhost/api/webhooks/stripe", {
  method: "POST",
});

function event(over: Record<string, unknown> = {}): Stripe.Event {
  return {
    id: "evt_1",
    type: "customer.updated",
    api_version: "2026-08-26.dahlia",
    data: { object: { id: "cus_1" } },
    ...over,
  } as unknown as Stripe.Event;
}

function stripeError(props: Record<string, unknown>, message = "refused") {
  return Object.assign(new Error(message), props);
}

let logged: string[];

beforeEach(() => {
  retrieve.mockReset();
  logged = [];
  for (const method of ["error", "warn", "log"] as const) {
    vi.spyOn(console, method).mockImplementation((...args: unknown[]) => {
      logged.push(args.map((a) => JSON.stringify(a)).join(" "));
    });
  }
});

describe("confirmStripeEvent", () => {
  it("asks for the event by id with a short timeout and one retry", async () => {
    retrieve.mockResolvedValue(event());
    const result = await confirmStripeEvent(request, event(), { stage: "s" });

    expect(result.ok).toBe(true);
    expect(retrieve).toHaveBeenCalledWith("evt_1", undefined, {
      timeout: 5_000,
      maxNetworkRetries: 1,
    });
  });

  it("asks as the connected account and puts that account on the copy", async () => {
    retrieve.mockResolvedValue(event());
    const result = await confirmStripeEvent(request, event({ account: "acct_A" }), {
      stage: "s",
      connectedAccountId: "acct_A",
    });

    expect(retrieve).toHaveBeenCalledWith("evt_1", undefined, {
      timeout: 5_000,
      maxNetworkRetries: 1,
      stripeAccount: "acct_A",
    });
    expect(result.ok && result.event.account).toBe("acct_A");
  });

  it("returns the retrieved copy, not the delivered one", async () => {
    const copy = event({ data: { object: { id: "cus_from_stripe" } } });
    retrieve.mockResolvedValue(copy);
    const result = await confirmStripeEvent(request, event(), { stage: "s" });

    expect(result.ok && result.event).toBe(copy);
  });

  it("accepts two copies that both carry no API version", async () => {
    retrieve.mockResolvedValue(event({ api_version: null }));
    const result = await confirmStripeEvent(request, event({ api_version: null }), {
      stage: "s",
    });

    expect(result.ok).toBe(true);
  });

  it("refuses an event Stripe does not have", async () => {
    retrieve.mockRejectedValue(stripeError({ code: "resource_missing", statusCode: 404 }));
    const result = await confirmStripeEvent(request, event(), { stage: "s" });

    expect(!result.ok && result.response.status).toBe(400);
  });

  it("refuses an event with no id without asking Stripe", async () => {
    const result = await confirmStripeEvent(request, event({ id: "" }), { stage: "s" });

    expect(!result.ok && result.response.status).toBe(400);
    expect(retrieve).not.toHaveBeenCalled();
  });

  it("asks for a retry on any other failure and logs no Stripe message text", async () => {
    retrieve.mockRejectedValue(
      stripeError(
        { type: "StripeAuthenticationError", statusCode: 401 },
        "DETAIL-THAT-MUST-STAY-OUT-OF-LOGS",
      ),
    );
    const result = await confirmStripeEvent(request, event(), { stage: "s" });

    expect(!result.ok && result.response.status).toBe(503);
    const output = logged.join("\n");
    expect(output).toContain("type=StripeAuthenticationError");
    expect(output).toContain("evt_1");
    expect(output).not.toContain("DETAIL-THAT-MUST-STAY-OUT-OF-LOGS");
  });

  it("asks for a retry when the Stripe client itself cannot be used", async () => {
    retrieve.mockImplementation(() => {
      throw new Error("STRIPE_SECRET_KEY is not set");
    });
    const result = await confirmStripeEvent(request, event(), { stage: "s" });

    expect(!result.ok && result.response.status).toBe(503);
  });

  it("names both versions when they differ", async () => {
    retrieve.mockResolvedValue(event({ api_version: "2024-06-20" }));
    const result = await confirmStripeEvent(request, event(), { stage: "s" });

    expect(!result.ok && result.response.status).toBe(503);
    expect(logged.join("\n")).toContain(
      "delivered 2026-08-26.dahlia, retrieved 2024-06-20",
    );
  });
});
