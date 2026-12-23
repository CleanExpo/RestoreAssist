/**
 * RA-7721 — a Founding Trial business holds every add-on free. Checkout must
 * refuse to sell one, so nothing included is ever billed. Mocks mirror
 * technician-seats-checkout.test.ts and use the REAL registry.
 */

import { describe, it, expect, vi, beforeEach } from "vitest";
import { NextRequest, NextResponse } from "next/server";

vi.mock("next-auth", () => ({ getServerSession: vi.fn() }));
vi.mock("@/lib/auth", () => ({ authOptions: {} }));
vi.mock("@/lib/rate-limiter", () => ({
  applyRateLimit: vi.fn(async () => null),
}));
vi.mock("@/lib/idempotency", () => ({
  getIdempotencyKey: vi.fn(() => ({ ok: true, key: "click-key-1" })),
  forgetIdempotentResponse: vi.fn(async () => undefined),
  withIdempotency: vi.fn(
    async (
      req: NextRequest,
      _scope: string,
      handler: (raw: string) => Promise<Response>,
    ) => handler(await req.text()),
  ),
}));

const stripeMock = vi.hoisted(() => ({
  customers: { create: vi.fn() },
  prices: { create: vi.fn() },
  checkout: {
    sessions: {
      create: vi.fn(),
      expire: vi.fn(),
      retrieve: vi.fn(),
      list: vi.fn(async () => ({ data: [] })),
    },
  },
  subscriptions: { retrieve: vi.fn(), update: vi.fn() },
}));
vi.mock("@/lib/stripe", () => ({ stripe: stripeMock }));

vi.mock("@/lib/prisma", () => ({
  prisma: {
    user: { findUnique: vi.fn(), update: vi.fn() },
    featureEntitlement: { findUnique: vi.fn(), update: vi.fn() },
    idempotencyRecord: { findFirst: vi.fn(async () => null), findUnique: vi.fn(async () => null) },
    workspace: { findMany: vi.fn(async () => [{ id: "ws_9" }]), findFirst: vi.fn(async () => ({ id: "ws_9" })) },
  },
}));

vi.mock("@/lib/workspace/provision", () => ({
  ensureWorkspaceForUser: vi.fn(async () => ({ id: "ws_9" })),
}));
vi.mock("@/lib/billing/fulfill-recurring-addon", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  syncRecurringAddonsFromStripe: vi.fn(async () => undefined),
}));

vi.mock("@/lib/workspace/provider-connections", () => ({
  getWorkspaceForUser: vi.fn(),
}));

import { POST } from "../route";
import { getServerSession } from "next-auth";
import { prisma } from "@/lib/prisma";
import { PRICING_CONFIG } from "@/lib/pricing";
import { getRecurringAddon } from "@/lib/billing/addon-registry";
import { getWorkspaceForUser } from "@/lib/workspace/provider-connections";
import { forgetIdempotentResponse, withIdempotency } from "@/lib/idempotency";

function makeRequest(body: unknown) {
  return new NextRequest("http://localhost/api/addons/checkout", {
    method: "POST",
    body: JSON.stringify(body),
    headers: { "content-type": "application/json" },
  });
}

describe("POST /api/addons/checkout — Founding Trial add-ons are not sold (RA-7721)", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(prisma.idempotencyRecord.findUnique).mockResolvedValue(null);
    vi.mocked(getServerSession).mockResolvedValue({
      user: { id: "u1", email: "owner@example.com", name: "Owner" },
    } as never);
    vi.mocked(prisma.user.findUnique).mockResolvedValue({
      role: "ADMIN",
      subscriptionStatus: "ACTIVE",
      stripeCustomerId: "cus_1",
      subscriptionId: "sub_base_1",
    } as never);
    vi.mocked(getWorkspaceForUser).mockResolvedValue({
      id: "ws_9",
      name: "Fixture Restoration",
    });
    stripeMock.checkout.sessions.create.mockResolvedValue({
      id: "cs_1",
      url: "https://checkout.stripe.com/x",
    });
  });

  it.each(["TECHNICIAN_SEATS", "BOOKKEEPING", "VOICE"])(
    "refuses %s with 409 and creates no Stripe checkout or subscription change",
    async (addonKey) => {
      vi.mocked(prisma.featureEntitlement.findUnique).mockResolvedValue({
        active: true,
        stripeSubscriptionId: null,
        stripePriceId: "complimentary:founding-trial",
      } as never);
      const res = await POST(makeRequest({ addonKey, quantity: 1 }));
      expect(res.status).toBe(409);
      expect(stripeMock.checkout.sessions.create).not.toHaveBeenCalled();
      expect(stripeMock.subscriptions.update).not.toHaveBeenCalled();
      expect(stripeMock.subscriptions.retrieve).not.toHaveBeenCalled();
    },
  );

  it.each([null, [], "VOICE"])("refuses a body that is not an object: %j", async (body) => {
    const res = await POST(makeRequest(body));
    expect(res.status).toBe(400);
    expect(stripeMock.checkout.sessions.create).not.toHaveBeenCalled();
  });

  it.each([
    { addonKey: ["VOICE"] },
    { addonKey: "constructor" },
    { addonKey: "TECHNICIAN_SEATS", quantity: null },
    { addonKey: "TECHNICIAN_SEATS", quantity: 1, expectedSeats: 1e300 },
  ])("refuses %j", async (body) => {
    vi.mocked(prisma.featureEntitlement.findUnique).mockResolvedValue(null);
    expect((await POST(makeRequest(body))).status).toBe(400);
    expect(stripeMock.checkout.sessions.create).not.toHaveBeenCalled();
  });

  it("while a grant is being checked, answers before the saved reply and creates no Stripe customer", async () => {
    vi.mocked(prisma.idempotencyRecord.findFirst).mockResolvedValueOnce({ id: "hold" } as never);
    const res = await POST(makeRequest({ addonKey: "VOICE" }));
    expect(res.status).toBe(409);
    expect(JSON.stringify(await res.json())).toContain("being set up");
    // The saved reply, the plan check and the Stripe customer are all inside it.
    expect(withIdempotency).not.toHaveBeenCalled();
  });

  it.each([
    ["an add-on held free", { addonKey: "VOICE" }, 409],
    ["an invalid seat count", { addonKey: "TECHNICIAN_SEATS", quantity: 0 }, 400],
  ])("refusing %s creates no Stripe customer", async (_name, body, status) => {
    vi.mocked(prisma.user.findUnique).mockResolvedValue({
      role: "ADMIN",
      subscriptionStatus: "ACTIVE",
      stripeCustomerId: null,
    } as never);
    vi.mocked(prisma.featureEntitlement.findUnique).mockResolvedValue(
      (status === 409 ? { stripePriceId: "complimentary:founding-trial" } : null) as never,
    );
    expect((await POST(makeRequest(body))).status).toBe(status);
    expect(stripeMock.customers.create).not.toHaveBeenCalled();
  });

  it("answers in plain words when the grant check itself fails", async () => {
    vi.mocked(prisma.idempotencyRecord.findFirst).mockRejectedValueOnce(new Error("db down"));
    const res = await POST(makeRequest({ addonKey: "VOICE" }));
    expect(res.status).toBe(500);
    expect(JSON.stringify(await res.json())).not.toContain("db down");
  });

  const savedInStripe = (status: string, workspaceId: string) => {
    stripeMock.checkout.sessions.expire.mockResolvedValue({});
    stripeMock.checkout.sessions.retrieve.mockResolvedValue({ status, metadata: { workspaceId } });
  };

  it("withholds a saved link when a grant starts while the retry is answered", async () => {
    vi.mocked(prisma.idempotencyRecord.findFirst)
      .mockResolvedValueOnce(null as never)
      .mockResolvedValueOnce({ id: "hold" } as never);
    vi.mocked(withIdempotency).mockResolvedValueOnce(
      NextResponse.json({ sessionId: "cs_saved", url: "https://checkout.stripe.com/saved" }),
    );
    savedInStripe("open", "ws_9");
    const res = await POST(makeRequest({ addonKey: "VOICE" }));
    expect(res.status).toBe(409);
    expect(JSON.stringify(await res.json())).not.toContain("checkout.stripe.com");
    expect(stripeMock.checkout.sessions.expire).toHaveBeenCalledWith("cs_saved");
    // The closed link must not be what the next retry gets.
    expect(forgetIdempotentResponse).toHaveBeenCalledWith(
      expect.anything(),
      "u1",
      expect.stringContaining("cs_saved"),
    );
  });

  const heldFor = (workspaceId: string) =>
    vi.mocked(prisma.idempotencyRecord.findFirst).mockImplementation((async (args: {
      where: { cacheKey: { in: string[] } };
    }) =>
      args.where.cacheKey.in.includes(`founding-trial-grant:${workspaceId}`)
        ? { id: "hold" }
        : null) as never);

  it("refuses a buyer who is only a member of the business being granted, before the saved reply", async () => {
    vi.mocked(prisma.workspace.findMany).mockResolvedValueOnce([]);
    vi.mocked(getWorkspaceForUser).mockResolvedValue({ id: "ws_member_of", name: "Other" });
    heldFor("ws_member_of");
    expect((await POST(makeRequest({ addonKey: "VOICE" }))).status).toBe(409);
    expect(withIdempotency).not.toHaveBeenCalled();
    vi.mocked(prisma.idempotencyRecord.findFirst).mockImplementation((async () => null) as never);
  });

  // What a retry with a saved link gets, by what Stripe says about it now.
  it.each([
    ["open, for this business", "open", "ws_9", 200, false],
    // Paid: starting again could sell the same thing twice.
    ["already paid", "complete", "ws_9", 200, false],
    ["paid, for a business the buyer left", "complete", "ws_left", 200, false],
    ["closed", "expired", "ws_9", 409, false],
    ["open, for a business the buyer left", "open", "ws_left", 409, true],
  ])("a saved link that is %s", async (_name, status, workspaceId, answer, closes) => {
    vi.mocked(withIdempotency).mockResolvedValueOnce(
      NextResponse.json({ sessionId: "cs_saved", url: "https://checkout.stripe.com/saved" }),
    );
    savedInStripe(status, workspaceId);
    const res = await POST(makeRequest({ addonKey: "VOICE" }));
    expect(res.status).toBe(answer);
    expect(stripeMock.checkout.sessions.expire).toHaveBeenCalledTimes(closes ? 1 : 0);
    // Forgotten when refused, so the next try starts a new checkout.
    expect(forgetIdempotentResponse).toHaveBeenCalledTimes(answer === 409 ? 1 : 0);
    expect(stripeMock.checkout.sessions.create).not.toHaveBeenCalled();
  });

  it("a first seat purchase that sets up the business is saved where its retry looks", async () => {
    vi.mocked(prisma.featureEntitlement.findUnique).mockResolvedValue(null);
    vi.mocked(getWorkspaceForUser).mockResolvedValueOnce(null);
    await POST(makeRequest({ addonKey: "TECHNICIAN_SEATS", quantity: 1 }));
    await POST(makeRequest({ addonKey: "TECHNICIAN_SEATS", quantity: 1 }));
    expect(vi.mocked(withIdempotency).mock.calls.map((c) => c[1])).toEqual(["u1", "u1"]);
  });

  it("closes the new session when its reply cannot be saved", async () => {
    vi.mocked(prisma.featureEntitlement.findUnique).mockResolvedValue(null);
    vi.mocked(withIdempotency).mockImplementationOnce(async (req, _scope, handler) => {
      await handler(await req.text());
      throw new Error("db down");
    });
    expect((await POST(makeRequest({ addonKey: "VOICE" }))).status).toBe(500);
    expect(stripeMock.checkout.sessions.expire).toHaveBeenCalledWith("cs_1");
  });

  it("closes the new session when the last grant check fails, and the buyer gets no link", async () => {
    vi.mocked(prisma.featureEntitlement.findUnique).mockResolvedValue(null);
    vi.mocked(prisma.idempotencyRecord.findFirst)
      .mockResolvedValueOnce(null as never)
      .mockRejectedValueOnce(new Error("db down"));
    // A tidy-up that fails does not change the answer.
    stripeMock.checkout.sessions.expire.mockRejectedValueOnce(new Error("stripe down"));
    const res = await POST(makeRequest({ addonKey: "VOICE" }));
    expect(res.status).toBe(500);
    expect(JSON.stringify(await res.json())).not.toContain("checkout.stripe.com");
    expect(stripeMock.checkout.sessions.expire).toHaveBeenCalledWith("cs_1");
  });

  it("closes the new session when the check right after creating it fails", async () => {
    vi.mocked(prisma.featureEntitlement.findUnique)
      .mockResolvedValueOnce(null)
      .mockRejectedValueOnce(new Error("db down"));
    expect((await POST(makeRequest({ addonKey: "VOICE" }))).status).toBe(500);
    expect(stripeMock.checkout.sessions.expire).toHaveBeenCalledWith("cs_1");
  });

  it("does not raise a paid seat subscription once a grant has started", async () => {
    vi.mocked(prisma.idempotencyRecord.findFirst)
      .mockResolvedValueOnce(null as never)
      .mockResolvedValueOnce({ id: "hold" } as never);
    vi.mocked(prisma.featureEntitlement.findUnique).mockResolvedValue({
      active: true,
      stripeSubscriptionId: "sub_seats",
      stripePriceId: "price_seats",
    } as never);
    stripeMock.subscriptions.retrieve.mockResolvedValue({
      id: "sub_seats",
      status: "active",
      items: { data: [{ id: "si_1", quantity: 1 }] },
    });
    expect((await POST(makeRequest({ addonKey: "TECHNICIAN_SEATS", quantity: 1 }))).status).toBe(409);
    expect(stripeMock.subscriptions.update).not.toHaveBeenCalled();
  });

  it("still sells a report pack while a grant is being checked, because a grant never gives those", async () => {
    vi.mocked(prisma.idempotencyRecord.findFirst).mockResolvedValue({ id: "hold" } as never);
    const pack = Object.keys(PRICING_CONFIG.addons).find((k) => !getRecurringAddon(k))!;
    const res = await POST(makeRequest({ addonKey: pack }));
    vi.mocked(prisma.idempotencyRecord.findFirst).mockResolvedValue(null as never);
    expect(res.status).toBe(200);
    expect(stripeMock.checkout.sessions.create.mock.calls[0][0].mode).toBe("payment");
  });

  it("still sells an add-on the business does not hold free", async () => {
    vi.mocked(prisma.featureEntitlement.findUnique).mockResolvedValue(null);
    const res = await POST(makeRequest({ addonKey: "BOOKKEEPING" }));
    expect(res.status).toBe(200);
    expect(stripeMock.checkout.sessions.create).toHaveBeenCalledTimes(1);
    expect(stripeMock.checkout.sessions.expire).not.toHaveBeenCalled();
  });

  it("sells nothing while a grant is being checked, and sells again once the hold has ended", async () => {
    vi.mocked(prisma.featureEntitlement.findUnique).mockResolvedValue(null);
    const holdUntil = (ms: number) =>
      vi
        .mocked(prisma.idempotencyRecord.findUnique)
        .mockResolvedValue({ expiresAt: new Date(Date.now() + ms) } as never);
    holdUntil(60_000);
    const held = await POST(makeRequest({ addonKey: "BOOKKEEPING" }));
    expect(held.status).toBe(409);
    // Not saved, so a retry with the same key is checked again.
    expect(held.headers.get("X-RestoreAssist-Idempotency-No-Cache")).toBe("true");
    expect(stripeMock.checkout.sessions.create).not.toHaveBeenCalled();
    holdUntil(-1_000);
    expect((await POST(makeRequest({ addonKey: "BOOKKEEPING" }))).status).toBe(200);
  });

  it("withholds the link when a grant starts while the session is being created", async () => {
    vi.mocked(prisma.featureEntitlement.findUnique).mockResolvedValue(null);
    vi.mocked(prisma.idempotencyRecord.findUnique).mockImplementation((async () =>
      stripeMock.checkout.sessions.create.mock.calls.length
        ? { expiresAt: new Date(Date.now() + 60_000) }
        : null) as never);
    stripeMock.checkout.sessions.expire.mockResolvedValue({});
    const res = await POST(makeRequest({ addonKey: "VOICE" }));
    expect(res.status).toBe(409);
    expect(JSON.stringify(await res.json())).not.toContain("checkout.stripe.com");
    expect(stripeMock.checkout.sessions.expire).toHaveBeenCalledWith("cs_1");
  });

  // Codex r7 P1-DRAIN-UNBOUNDED-INFLIGHT: a request that passed the check
  // before a grant committed must not hand out a payable session after it.
  describe("a grant that commits while the request is creating the session", () => {
    const complimentary = {
      active: true,
      stripeSubscriptionId: null,
      stripePriceId: "complimentary:founding-trial",
    };
    beforeEach(() => {
      // Not free until the Stripe session exists; free from then on.
      vi.mocked(prisma.featureEntitlement.findUnique).mockImplementation(
        (async () =>
          stripeMock.checkout.sessions.create.mock.calls.length
            ? complimentary
            : null) as never,
      );
    });

    it.each(["TECHNICIAN_SEATS", "BOOKKEEPING"])(
      "%s: withholds the payment link, answers 409 and expires the session",
      async (addonKey) => {
        stripeMock.checkout.sessions.expire.mockResolvedValue({});
        const res = await POST(makeRequest({ addonKey, quantity: 1 }));
        expect(stripeMock.checkout.sessions.create).toHaveBeenCalledTimes(1);
        expect(res.status).toBe(409);
        expect(JSON.stringify(await res.json())).not.toContain("checkout.stripe.com");
        expect(stripeMock.checkout.sessions.expire).toHaveBeenCalledWith("cs_1");
      },
    );

    // Codex r7's schedule, run against the real grant: the request's seat
    // lookup stalls past the grant's whole run. Only a session whose link the
    // route handed out can be paid.
    it.each([299_000, 301_000])(
      "with the grant running, a request stalled %i ms never leaves a free add-on also billed",
      async (stall) => {
        vi.useFakeTimers();
        try {
          const { runFoundingTrialGrant } = await import("@/lib/billing/founding-trial-grant");
          const rows = new Map<string, Record<string, unknown>>();
          const sessions: Array<Record<string, unknown>> = [];
          const subs: Array<Record<string, unknown>> = [];
          let reached!: () => void;
          const stalled = new Promise<void>((r) => (reached = r));
          let calls = 0;
          let hold: { expiresAt: Date } | null = null;
          vi.mocked(prisma.idempotencyRecord.findUnique).mockImplementation(
            (async () => hold) as never,
          );
          vi.mocked(prisma.featureEntitlement.findUnique).mockImplementation((async (
            args: { where: { workspaceId_sku: { sku: string } } },
          ) => {
            calls += 1;
            if (calls === 2) {
              reached();
              await new Promise((r) => setTimeout(r, stall));
              return null; // read taken before the grant committed
            }
            return rows.get(args.where.workspaceId_sku.sku) ?? null;
          }) as never);
          stripeMock.checkout.sessions.create.mockImplementation(async () => {
            const s = { id: "cs_late", status: "open", customer: "cus_1", url: "https://checkout.stripe.com/late",
              metadata: { type: "addon_subscription", sku: "TECHNICIAN_SEATS", workspaceId: "ws_9" } };
            sessions.push(s);
            return s;
          });
          stripeMock.checkout.sessions.expire.mockImplementation(async (id: string) => {
            for (const s of sessions) if (s.id === id) s.status = "expired";
            return {};
          });
          const match = (row: Record<string, unknown>, where: Record<string, unknown>) =>
            Object.entries(where).every(([k, v]) => row[k] === v);
          // A business the grant accepts: ABN confirmed by ABR at signup, an
          // owner on an expired 15-day trial (review r3 P0: without these the
          // grant refused as unverified_abn and the race was never run).
          const owner = {
            subscriptionStatus: "EXPIRED",
            trialEndsAt: new Date(Date.now() - 13 * 86_400_000),
            creditsRemaining: 0,
            subscriptionId: null,
            lifetimeAccess: false,
          };
          const db: Record<string, unknown> = {
            organization: {
              findUnique: async ({ where }: { where: { id: string } }) =>
                where.id === "org_1" ? { ownerId: "u1", abn: "51824753556" } : null,
            },
            hydrationJob: {
              findUnique: async ({ where }: { where: { organizationId_kind: { organizationId: string; kind: string } } }) =>
                where.organizationId_kind.organizationId === "org_1" && where.organizationId_kind.kind === "ABR"
                  ? { status: "READY", payload: { abn: "51824753556", status: "ACTIVE", legalName: "FIXTURE RESTORATION PTY LTD", tradingNames: [] } }
                  : null,
            },
            $queryRaw: async () => [{}],
            subscriptionEvent: { create: async () => ({}) },
            idempotencyRecord: {
              createMany: async ({ data }: { data: Array<{ expiresAt: Date }> }) => {
                hold = { expiresAt: data[0].expiresAt };
                return { count: 1 };
              },
              deleteMany: async () => {
                const count = hold ? 1 : 0;
                hold = null;
                return { count };
              },
            },
            user: {
              findUnique: async ({ where }: { where: { id: string } }) => (where.id === "u1" ? { ...owner } : null),
              updateMany: async ({ where, data }: { where: { id: string }; data: object }) => {
                if (where.id !== "u1") return { count: 0 };
                Object.assign(owner, data);
                return { count: 1 };
              },
            },
            workspace: { findFirst: async () => ({ id: "ws_9" }) },
            featureEntitlement: {
              findMany: async () => [...rows.values()],
              updateMany: async ({ where, data }: { where: Record<string, unknown>; data: object }) => {
                let count = 0;
                for (const r of rows.values()) if (match(r, where)) { Object.assign(r, data); count++; }
                return { count };
              },
              createMany: async ({ data }: { data: Array<Record<string, unknown>> }) => {
                const d = data[0];
                if (rows.has(d.sku as string)) return { count: 0 };
                rows.set(d.sku as string, { stripeSubscriptionId: null, ...d });
                return { count: 1 };
              },
              deleteMany: async ({ where }: { where: Record<string, unknown> }) => {
                let count = 0;
                for (const [k, r] of rows) if (match(r, where)) { rows.delete(k); count++; }
                return { count };
              },
            },
          };
          db.$transaction = async (fn: (tx: unknown) => unknown) => fn(db);
          const iter = <T,>(items: () => T[]) => ({ async *[Symbol.asyncIterator]() { yield* items(); } });
          const stripe = {
            checkout: { sessions: { list: () => iter(() => sessions.filter((s) => s.status === "open")) } },
            subscriptions: { list: () => iter(() => subs) },
          };

          const pendingCheckout = POST(makeRequest({ addonKey: "TECHNICIAN_SEATS", quantity: 1 }));
          await stalled;
          const pendingGrant = runFoundingTrialGrant({ db: db as never, stripe: stripe as never, organizationId: "org_1", apply: true });
          await vi.advanceTimersByTimeAsync(stall + 1_000);
          const grant = await pendingGrant;
          const res = await pendingCheckout;
          const body = await res.json();
          // The buyer pays only if the route handed them the link.
          if (body.url) {
            subs.push({ id: "sub_late", status: "active", customer: "cus_1",
              metadata: { type: "technician_seats_addon", sku: "TECHNICIAN_SEATS", workspaceId: "ws_9" } });
          }
          // The grant really ran and holds the seats free...
          expect(grant.status).toBe("granted");
          expect(rows.get("TECHNICIAN_SEATS")).toMatchObject({
            active: true,
            stripeSubscriptionId: null,
            stripePriceId: "complimentary:founding-trial",
          });
          // ...so the stalled request must refuse and hand out no payable link.
          expect(res.status).toBe(409);
          expect(body.url).toBeUndefined();
          expect(JSON.stringify(body)).not.toContain("checkout.stripe.com");
          expect(subs).toHaveLength(0);
        } finally {
          vi.useRealTimers();
        }
      },
    );

    it("still withholds the link when Stripe will not expire the session", async () => {
      stripeMock.checkout.sessions.expire.mockRejectedValue(new Error("stripe down"));
      const res = await POST(makeRequest({ addonKey: "VOICE" }));
      expect(res.status).toBe(409);
      expect(JSON.stringify(await res.json())).not.toContain("checkout.stripe.com");
    });
  });
});
