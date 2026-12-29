import { describe, it, expect, beforeEach, vi } from "vitest";
import { NextRequest } from "next/server";
import { asked as askedClient, job } from "@/lib/estimate/__tests__/helpers/asked";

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
/** The report's one row for the question, what was kept of it, and the job now. */
const db: {
  row: Row | null;
  record: { id: string; details: string } | null;
  job: ReturnType<typeof job>;
} = { row: null, record: null, job: job() };
vi.mock("@/lib/prisma", () => {
  const prisma = {
    $queryRaw: async () => [],
    $transaction: (fn: (tx: unknown) => unknown) => fn(prisma),
    clientUser: {
      findUnique: (...a: unknown[]) => clientUserFindUnique(...a),
    },
    report: {
      findFirst: (...a: unknown[]) => reportFindFirst(...a),
      findUniqueOrThrow: async () => db.job,
    },
    securityEvent: {
      findMany: async (args: { where: { id: { in: string[] } } }) =>
        db.record && args.where.id.in.includes(db.record.id) ? [db.record] : [],
    },
    reportApproval: {
      findUnique: async (args: {
        where: { reportId_approvalType: { reportId: string; approvalType: string } };
      }) =>
        args.where.reportId_approvalType.reportId === "r_1" &&
        db.row?.approvalType === args.where.reportId_approvalType.approvalType
          ? { ...db.row }
          : null,
      findUniqueOrThrow: async () => ({ ...db.row }),
      updateMany: async (args: {
        where: { id: string; status: string };
        data: Partial<Row>;
      }) => {
        // A row matches only on every field asked about, as in the database.
        const held: Record<string, unknown> = { ...db.row, reportId: "r_1" };
        if (!db.row || Object.entries(args.where).some(([field, value]) => held[field] !== value)) {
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
/** The office asks, then `over` changes the row behind the client's back. */
async function asked(over: Partial<Row> = {}, type: "COST_ESTIMATE" | "SCOPE_OF_WORK" = "COST_ESTIMATE") {
  const { row, record } = await askedClient(type, undefined, undefined, over.id);
  db.row = { ...row, ...over };
  db.record = record;
}
/** Sends an answer, and says what became of the row. */
async function reply(req: NextRequest) {
  const res = await POST(req, ctx);
  return { status: res.status, saved: db.row?.status, at: db.row?.respondedAt };
}
const cost = (over: object = {}) =>
  postReq({ ...approve, approvalType: "COST_ESTIMATE", ...over });

beforeEach(() => {
  authenticateClientRequest.mockReset();
  reportFindFirst.mockReset();
  reportFindFirst.mockResolvedValue({ id: "r_1" });
  clientUserFindUnique.mockReset();
  db.row = null;
  db.record = null;
  db.job = job();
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
    await asked();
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
    await asked({}, "SCOPE_OF_WORK");
    expect(await reply(postReq(approve))).toMatchObject({ status: 201, saved: "APPROVED" });
  });

  it.each<[string, () => unknown]>([
    ["nothing was asked", () => undefined],
    ["the page shows an older request", () => asked({ id: "ap_2" })],
    ["the estimate now has another price", async () => {
      await asked();
      db.job.estimates[0].totalIncGST = 2677.15;
    }],
    ["the quote was withdrawn", async () => {
      await asked();
      db.job.estimates[0].status = "WITHDRAWN";
    }],
    ["the quote now follows another scope", async () => {
      await asked();
      db.job.estimates[0].scopeId = "s_2";
    }],
    ["the job now belongs to another client", async () => {
      await asked();
      db.job.clientId = "c_2";
    }],
    ["it is from before anyone recorded what was asked", async () => {
      await asked();
      db.record = null;
    }],
    ["there is no price to say yes to", () => asked({ amount: null })],
    ["it was already answered another way", () => asked({ status: "REJECTED" })],
  ])("refuses when %s, and writes nothing", async (_name, given) => {
    await given();
    const before = db.row && { ...db.row };
    expect((await POST(cost(), ctx)).status).toBe(409);
    expect(db.row).toEqual(before);
  });

  it("refuses when the page doesn't say which request it shows", async () => {
    await asked();
    expect(await reply(cost({ approvalId: undefined }))).toMatchObject({
      status: 409,
      saved: "PENDING",
    });
  });

  it("confirms the same answer again, when its first reply was lost", async () => {
    await asked();
    const first = await reply(cost());
    expect(first).toEqual({ status: 201, saved: "APPROVED", at: expect.any(Date) });
    const again = await reply(cost());
    expect(again).toEqual(first);
    expect(again.at).toBe(first.at);
  });

  it("an older page is refused, and the request it should show can be answered", async () => {
    await asked({ id: "ap_2" });
    expect((await reply(cost())).status).toBe(409);
    expect(await reply(cost({ approvalId: "ap_2" }))).toMatchObject({ status: 201, saved: "APPROVED" });
  });

  it("the receipt says what was saved, and never the figure", async () => {
    await asked();
    for (const _try of ["first", "retry"]) {
      const res = await POST(cost(), ctx);
      expect((await res.json()).approval).toEqual({
        id: "ap_1",
        approvalType: "COST_ESTIMATE",
        status: "APPROVED",
        respondedAt: db.row!.respondedAt!.toISOString(),
      });
    }
  });

  it.each<[string, () => void]>([
    ["nobody recorded who was asked", () => void (db.record = null)],
    ["another client was asked", () => void (db.job.clientId = "c_2")],
  ])("an answer already there is not confirmed when %s", async (_why, change) => {
    await asked({ status: "APPROVED", respondedAt: new Date() });
    change();
    const res = await POST(cost(), ctx);
    expect(res.status).toBe(409);
    expect(JSON.stringify(await res.json())).not.toContain("2677");
  });

  it("answers 400 to a body that isn't an object, and to a note that isn't text", async () => {
    expect((await POST(postReq(null), ctx)).status).toBe(400);
    expect((await POST(cost({ clientComments: 5 }), ctx)).status).toBe(400);
  });
});
