/**
 * Licence gate on manual/bank-deposit payment recording.
 *
 * RA-6920 B4 gated this route on the PAYMENTS add-on. Founder ruling R2
 * (Phill McGurk, 21/12/2026) moved it: every current licence may record a
 * manual payment, and the add-on keeps online card payments only. The gate is
 * now requireActiveSubscription: a current licence (ACTIVE, or a trial inside
 * its window) is allowed through; a lapsed one gets a fail-closed 402.
 * See manual-payment-every-licence.test.ts for the full ruling proof.
 */

import { describe, expect, it, vi, beforeEach } from "vitest";
import { NextRequest, NextResponse } from "next/server";

const invoiceFindUnique = vi.hoisted(() => vi.fn());
const userFindUnique = vi.hoisted(() => vi.fn());
const inviteFindFirst = vi.hoisted(() => vi.fn());
const transaction = vi.hoisted(() => vi.fn());

vi.mock("next-auth", () => ({ getServerSession: vi.fn() }));
vi.mock("@/lib/auth", () => ({ authOptions: {} }));
vi.mock("@/lib/idempotency", () => ({
  MAX_BODY_CACHE_BYTES: 1_000_000,
  getIdempotencyKey: () => ({ ok: true, key: null }),
  withIdempotency: vi.fn(
    async (
      req: Request,
      _userId: string,
      fn: (raw: string) => Promise<Response>,
    ) => fn(await req.text()),
  ),
}));
vi.mock("@/lib/prisma", () => ({
  prisma: {
    invoice: { findUnique: invoiceFindUnique },
    user: { findUnique: userFindUnique },
    userInvite: { findFirst: inviteFindFirst },
    $transaction: transaction,
  },
}));
vi.mock("@/lib/billing/subscription-gate", () => ({
  requireActiveSubscription: vi.fn(),
}));

import { getServerSession } from "next-auth";
import { requireActiveSubscription } from "@/lib/billing/subscription-gate";
import { POST } from "../route";

const mockSession = getServerSession as unknown as ReturnType<typeof vi.fn>;
const mockLicenceGate = requireActiveSubscription as unknown as ReturnType<
  typeof vi.fn
>;
const mockFindUnique = invoiceFindUnique;

beforeEach(() => {
  vi.clearAllMocks();
  mockSession.mockResolvedValue({ user: { id: "u_test" } });
  // RA-8494: the real price rule runs; u_test is a solo owner by default.
  userFindUnique.mockResolvedValue({
    id: "u_test",
    role: "USER",
    organizationId: null,
    organizationLeftAt: null,
    organizationLeftId: null,
  });
  transaction.mockImplementation(
    async (fn: (tx: unknown) => Promise<unknown>) =>
      fn({ invoice: { findUnique: invoiceFindUnique } }),
  );
});

function makePost(body: object): NextRequest {
  return new NextRequest("http://localhost/api/invoices/inv_1/payments", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
}

function makeParams(): { params: Promise<{ id: string }> } {
  return { params: Promise.resolve({ id: "inv_1" }) };
}

describe("Licence gate (founder ruling R2, 21/12/2026)", () => {
  it("returns 402 when the licence is not current", async () => {
    mockLicenceGate.mockResolvedValue(
      NextResponse.json(
        { error: "Active subscription required", upgradeRequired: true },
        { status: 402 },
      ),
    );

    const res = await POST(
      makePost({ amount: 1000, paymentMethod: "BANK_TRANSFER" }),
      makeParams(),
    );

    expect(res.status).toBe(402);
    expect(mockLicenceGate).toHaveBeenCalledWith("u_test");
    // The invoice lookup must never be reached for a gated request.
    expect(mockFindUnique).not.toHaveBeenCalled();
  });

  it("returns 401 before checking the licence when unauthenticated", async () => {
    mockSession.mockResolvedValueOnce(null);

    const res = await POST(
      makePost({ amount: 1000, paymentMethod: "BANK_TRANSFER" }),
      makeParams(),
    );

    expect(res.status).toBe(401);
    expect(mockLicenceGate).not.toHaveBeenCalled();
  });

  it("passes the gate for a current licence and proceeds to the handler", async () => {
    mockLicenceGate.mockResolvedValue(null);
    // Invoice not found → the handler proceeds past the gate and returns its
    // own 404, proving the 402 gate was cleared.
    mockFindUnique.mockResolvedValue(null);

    const res = await POST(
      makePost({ amount: 1000, paymentMethod: "BANK_TRANSFER" }),
      makeParams(),
    );

    expect(res.status).toBe(404);
    expect(mockLicenceGate).toHaveBeenCalledWith("u_test");
  });
});

describe("RA-8494 — a technician never reaches payments", () => {
  it("refuses a technician inside a business before the licence or the invoice is read", async () => {
    userFindUnique.mockResolvedValue({
      id: "u_test",
      role: "USER",
      organizationId: "org_a",
      organizationLeftAt: null,
      organizationLeftId: null,
    });

    const res = await POST(
      makePost({ amount: 1000, paymentMethod: "BANK_TRANSFER" }),
      makeParams(),
    );

    expect(res.status).toBe(403);
    expect(mockLicenceGate).not.toHaveBeenCalled();
    expect(mockFindUnique).not.toHaveBeenCalled();
  });
});

describe("RA-7893 — a payment on an invoice from the technician's previous organisation", () => {
  it("refuses to record a payment on org B's licence for an invoice created in org A before the move", async () => {
    // u_test created inv_1 on 1 June in org A, then accepted an invite into
    // org B on 1 July. The caller-keyed gate passes on org B's licence.
    mockLicenceGate.mockResolvedValue(null);
    mockFindUnique.mockResolvedValue({
      userId: "u_test",
      createdAt: new Date("2026-06-01T00:00:00Z"),
    });
    userFindUnique.mockImplementation(
      async ({ where }: { where: { id: string } }) =>
        where.id === "u_test"
          ? {
              id: "u_test",
              // RA-8494: a manager, so the price rule lets the caller in and
              // the previous-organisation guard is what this case proves.
              role: "MANAGER",
              organizationId: "org_b",
              organization: { ownerId: "owner_b" },
              email: "u_test@example.com",
            }
          : null,
    );
    inviteFindFirst.mockResolvedValue({
      usedAt: new Date("2026-07-01T00:00:00Z"),
    });

    const res = await POST(
      makePost({ amount: 1000, paymentMethod: "BANK_TRANSFER" }),
      makeParams(),
    );

    expect(transaction).not.toHaveBeenCalled();
    expect(res.status).toBe(402);
  });
});
