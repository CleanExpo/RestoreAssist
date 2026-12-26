import { describe, it, expect, beforeEach, vi } from "vitest";
import { NextRequest } from "next/server";

// STORM T10 — insurer/client report approvals (Linda, portal). Locks the
// client-only auth, input validation, tenant-scoped report ownership, and the
// find-or-create upsert that records an APPROVED/REJECTED decision.

// The route now authenticates via the standalone portal JWT (bearer header),
// not a NextAuth session.
const authenticateClientRequest = vi.fn();
vi.mock("@/lib/portal/client-jwt", () => ({
  authenticateClientRequest: (...a: unknown[]) =>
    authenticateClientRequest(...a),
}));
vi.mock("@/lib/idempotency", () => ({
  withIdempotency: async (
    request: { text: () => Promise<string> },
    _key: string,
    cb: (raw: string) => Promise<unknown>,
  ) => cb(await request.text()),
}));
vi.mock("@/lib/api-errors", () => ({
  apiError: (_req: unknown, opts: { message: string; status: number }) =>
    new Response(JSON.stringify({ error: opts.message }), {
      status: opts.status,
      headers: { "content-type": "application/json" },
    }),
  fromException: () =>
    new Response(JSON.stringify({ error: "server" }), { status: 500 }),
}));

const reportFindFirst = vi.fn();
const approvalFindFirst = vi.fn();
const approvalCreate = vi.fn();
const approvalUpdateMany = vi.fn();
const approvalFindUnique = vi.fn();
const clientUserFindUnique = vi.fn();
vi.mock("@/lib/prisma", () => {
  const prisma = {
    $queryRaw: async () => [],
    $transaction: (fn: (tx: unknown) => unknown) => fn(prisma),
    clientUser: {
      findUnique: (...a: unknown[]) => clientUserFindUnique(...a),
    },
    report: { findFirst: (...a: unknown[]) => reportFindFirst(...a) },
    reportApproval: {
      findFirst: (...a: unknown[]) => approvalFindFirst(...a),
      create: (...a: unknown[]) => approvalCreate(...a),
      updateMany: (...a: unknown[]) => approvalUpdateMany(...a),
      findUnique: (...a: unknown[]) => approvalFindUnique(...a),
    },
  };
  return { prisma };
});

import { POST } from "../route";
import { credentialFingerprint } from "@/lib/portal/credential-fingerprint";

process.env.CLIENT_PORTAL_JWT_SECRET = "test-secret-at-least-32-chars-long!!";
const PASSWORD_HASH = "$2a$10$homeowner-password-hash";

const clientClaims = {
  sub: "u_c",
  clientId: "c_1",
  email: "homeowner@example.com",
  name: "Home Owner",
  typ: "client-portal",
  credentialFingerprint: credentialFingerprint(PASSWORD_HASH),
};
function postReq(body: unknown): NextRequest {
  return new NextRequest("http://localhost/api/portal/reports/r_1/approvals", {
    method: "POST",
    body: JSON.stringify(body),
    headers: { "content-type": "application/json" },
  });
}
const ctx = { params: Promise.resolve({ id: "r_1" }) };
const approve = { approvalType: "SCOPE_OF_WORK", status: "APPROVED" };

beforeEach(() => {
  authenticateClientRequest.mockReset();
  reportFindFirst.mockReset();
  approvalFindFirst.mockReset();
  approvalCreate.mockReset();
  approvalUpdateMany.mockReset();
  approvalFindUnique.mockReset();
  clientUserFindUnique.mockReset();
  authenticateClientRequest.mockResolvedValue(clientClaims);
  clientUserFindUnique.mockResolvedValue({
    id: "u_c",
    clientId: "c_1",
    passwordHash: PASSWORD_HASH,
  });
});

describe("POST /api/portal/reports/[id]/approvals", () => {
  it("returns 401 when the bearer token is missing or invalid", async () => {
    authenticateClientRequest.mockResolvedValueOnce(null);
    const res = await POST(postReq(approve), ctx);
    expect(res.status).toBe(401);
  });

  it("returns 400 for an invalid approval type", async () => {
    const res = await POST(postReq({ approvalType: "BOGUS", status: "APPROVED" }), ctx);
    expect(res.status).toBe(400);
  });

  it("returns 400 for an invalid status", async () => {
    const res = await POST(
      postReq({ approvalType: "SCOPE_OF_WORK", status: "MAYBE" }),
      ctx,
    );
    expect(res.status).toBe(400);
  });

  it("returns 404 when the report does not belong to the client", async () => {
    reportFindFirst.mockResolvedValueOnce(null);
    const res = await POST(postReq(approve), ctx);
    expect(res.status).toBe(404);
    expect(reportFindFirst.mock.calls[0][0].where).toMatchObject({
      id: "r_1",
      clientId: "c_1",
    });
  });

  it("creates a new approval when none is pending", async () => {
    reportFindFirst.mockResolvedValueOnce({ id: "r_1", clientId: "c_1" });
    approvalFindFirst.mockResolvedValueOnce(null);
    approvalCreate.mockResolvedValueOnce({ id: "ap_1", status: "APPROVED" });

    const res = await POST(postReq(approve), ctx);
    expect(res.status).toBe(201);
    const json = await res.json();
    expect(json.approval.id).toBe("ap_1");
    expect(approvalCreate.mock.calls[0][0].data).toMatchObject({
      reportId: "r_1",
      approvalType: "SCOPE_OF_WORK",
      status: "APPROVED",
    });
    expect(approvalUpdateMany).not.toHaveBeenCalled();
  });

  it("updates the existing pending approval instead of duplicating it", async () => {
    reportFindFirst.mockResolvedValueOnce({ id: "r_1", clientId: "c_1" });
    approvalFindFirst.mockResolvedValueOnce({ id: "ap_old", amount: null });
    approvalUpdateMany.mockResolvedValueOnce({ count: 1 });
    approvalFindUnique.mockResolvedValueOnce({
      id: "ap_old",
      status: "REJECTED",
    });

    const res = await POST(
      postReq({ approvalType: "SCOPE_OF_WORK", status: "REJECTED" }),
      ctx,
    );
    expect(res.status).toBe(201);
    expect(approvalUpdateMany.mock.calls[0][0].where).toEqual({
      id: "ap_old",
      status: "PENDING",
    });
    expect(approvalCreate).not.toHaveBeenCalled();
  });

  // RA-8455: the portal page now lets the homeowner answer a restorer's
  // PENDING request. The page sends no amount, so the update branch must keep
  // the one on the request, or the restorer's figure is wiped.
  it("keeps the restorer's requested amount when the client answers a pending request", async () => {
    reportFindFirst.mockResolvedValueOnce({ id: "r_1", clientId: "c_1" });
    approvalFindFirst.mockResolvedValueOnce({ id: "ap_req", amount: 5000 });
    approvalUpdateMany.mockResolvedValueOnce({ count: 1 });
    approvalFindUnique.mockResolvedValueOnce({ id: "ap_req", amount: 5000 });

    const res = await POST(
      postReq({ approvalType: "COST_ESTIMATE", status: "APPROVED" }),
      ctx,
    );
    expect(res.status).toBe(201);
    expect(approvalUpdateMany.mock.calls[0][0].data.amount).toBe(5000);
  });

  it.each([
    ["a new price", 9000, 267714],
    ["a price added since", 9000, null],
  ])("refuses an answer given before %s", async (_name, amount, seenTotalCents) => {
    reportFindFirst.mockResolvedValueOnce({ id: "r_1", clientId: "c_1" });
    approvalFindFirst.mockResolvedValueOnce({ id: "ap_req", amount });
    approvalUpdateMany.mockClear();

    const res = await POST(
      postReq({ approvalType: "COST_ESTIMATE", status: "APPROVED", seenTotalCents }),
      ctx,
    );
    expect(res.status).toBe(409);
    expect(approvalUpdateMany).not.toHaveBeenCalled();
  });

  it("takes an answer to the price on screen", async () => {
    reportFindFirst.mockResolvedValueOnce({ id: "r_1", clientId: "c_1" });
    approvalFindFirst.mockResolvedValueOnce({ id: "ap_req", amount: 2677.14 });
    approvalUpdateMany.mockResolvedValueOnce({ count: 1 });
    approvalFindUnique.mockResolvedValueOnce({ id: "ap_req", amount: 2677.14 });

    const res = await POST(
      postReq({ approvalType: "COST_ESTIMATE", status: "APPROVED", seenTotalCents: 267714 }),
      ctx,
    );
    expect(res.status).toBe(201);
  });
});
