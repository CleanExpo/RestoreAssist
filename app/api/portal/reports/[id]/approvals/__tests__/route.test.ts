import { describe, it, expect, beforeEach, vi } from "vitest";
import { NextRequest } from "next/server";

// STORM T10 — insurer/client report approvals (Linda, portal). Locks the
// client-only auth, input validation, tenant-scoped report ownership, and that
// an answer counts only for the request on the client's screen (RA-8455).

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
const clientUserFindUnique = vi.fn();
type Row = {
  id: string;
  approvalType: string;
  status: string;
  amount: number | null;
  clientComments: string | null;
  respondedAt: Date | null;
};
/** The report's one row for the question, and its estimate. */
const db: { row: Row | null; estimate: { status: string; totalIncGST: number } } = {
  row: null,
  estimate: { status: "CLIENT_REVIEW", totalIncGST: 2677.14 },
};
vi.mock("@/lib/prisma", () => {
  const prisma = {
    $queryRaw: async () => [],
    $transaction: (fn: (tx: unknown) => unknown) => fn(prisma),
    clientUser: {
      findUnique: (...a: unknown[]) => clientUserFindUnique(...a),
    },
    report: {
      findFirst: (...a: unknown[]) => reportFindFirst(...a),
      findUniqueOrThrow: async () => ({ estimates: [db.estimate], scope: { id: "s_1" } }),
    },
    reportApproval: {
      findUnique: async (args: {
        where: { reportId_approvalType: { approvalType: string } };
      }) =>
        db.row?.approvalType === args.where.reportId_approvalType.approvalType
          ? { ...db.row }
          : null,
      findUniqueOrThrow: async () => ({ ...db.row }),
      updateMany: async (args: {
        where: { id: string; status: string };
        data: Partial<Row>;
      }) => {
        if (db.row?.id !== args.where.id || db.row.status !== args.where.status) {
          return { count: 0 };
        }
        Object.assign(db.row, args.data);
        return { count: 1 };
      },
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
const approve = {
  approvalType: "SCOPE_OF_WORK",
  approvalId: "ap_1",
  status: "APPROVED",
};
const asked = (over: Partial<Row> = {}): Row => ({
  id: "ap_1",
  approvalType: "COST_ESTIMATE",
  status: "PENDING",
  amount: 2677.14,
  clientComments: null,
  respondedAt: null,
  ...over,
});
const cost = (over: object = {}) =>
  postReq({ ...approve, approvalType: "COST_ESTIMATE", ...over });

beforeEach(() => {
  authenticateClientRequest.mockReset();
  reportFindFirst.mockReset();
  reportFindFirst.mockResolvedValue({ id: "r_1" });
  clientUserFindUnique.mockReset();
  db.row = null;
  db.estimate = { status: "CLIENT_REVIEW", totalIncGST: 2677.14 };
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

  it("records the decision, the note and the time, and leaves the price alone", async () => {
    db.row = asked();
    const res = await POST(
      cost({ status: "CHANGES_REQUESTED", clientComments: "Split the drying", amount: 5 }),
      ctx,
    );
    expect(res.status).toBe(201);
    expect(db.row).toMatchObject({
      status: "CHANGES_REQUESTED",
      clientComments: "Split the drying",
      amount: 2677.14,
      respondedAt: expect.any(Date),
    });
  });

  it("answers a scope request, which has no price", async () => {
    db.row = asked({ approvalType: "SCOPE_OF_WORK", amount: null });
    expect((await POST(postReq(approve), ctx)).status).toBe(201);
    expect(db.row.status).toBe("APPROVED");
  });

  it.each<[string, () => Promise<Response>]>([
    ["nothing was asked", () => POST(cost(), ctx)],
    [
      "the page shows an older request",
      () => ((db.row = asked({ id: "ap_2" })), POST(cost(), ctx)),
    ],
    [
      "the page doesn't say which request it shows",
      () => ((db.row = asked()), POST(cost({ approvalId: undefined }), ctx)),
    ],
    [
      "the estimate now has another price",
      () => (
        (db.row = asked()), (db.estimate.totalIncGST = 2677.15), POST(cost(), ctx)
      ),
    ],
    [
      "the quote was withdrawn",
      () => (
        (db.row = asked()), (db.estimate.status = "WITHDRAWN"), POST(cost(), ctx)
      ),
    ],
    [
      "there is no price to say yes to",
      () => ((db.row = asked({ amount: null })), POST(cost(), ctx)),
    ],
    [
      "it was already answered another way",
      () => ((db.row = asked({ status: "REJECTED" })), POST(cost(), ctx)),
    ],
  ])("refuses when %s, and writes nothing", async (_name, send) => {
    const sent = send();
    const before = db.row && { ...db.row };
    expect((await sent).status).toBe(409);
    expect(db.row).toEqual(before);
  });

  it("lets a client turn down a request that has no price", async () => {
    db.row = asked({ amount: null });
    expect((await POST(cost({ status: "REJECTED" }), ctx)).status).toBe(201);
  });

  it("confirms the same answer again, when its first reply was lost", async () => {
    db.row = asked();
    await POST(cost(), ctx);
    const first = db.row.respondedAt;
    expect((await POST(cost(), ctx)).status).toBe(201);
    expect(db.row.respondedAt).toBe(first);
  });

  it("answers 400 to a body that isn't an object, and to a note that isn't text", async () => {
    expect((await POST(postReq(null), ctx)).status).toBe(400);
    expect((await POST(cost({ clientComments: 5 }), ctx)).status).toBe(400);
  });
});
