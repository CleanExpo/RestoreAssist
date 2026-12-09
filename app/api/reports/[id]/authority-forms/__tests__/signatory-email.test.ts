/**
 * RA-8960: the client signatory email on a new authority form must be the
 * client's whole address. It comes from the linked Client record when the
 * report has one, and only otherwise from the free-text contact line. The
 * old parse cut `name+tag@...` down to `tag@...`, a stranger's mailbox.
 *
 * Mocked Prisma: proves what the route writes, not a database round trip.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";

const mocks = vi.hoisted(() => ({
  getServerSession: vi.fn(),
  reportFindUnique: vi.fn(),
  userFindUnique: vi.fn(),
  formCreate: vi.fn(),
  formFindUnique: vi.fn(),
  signatureCreate: vi.fn(),
  signatureCreateMany: vi.fn(),
}));

vi.mock("next-auth", () => ({
  getServerSession: (...a: unknown[]) => mocks.getServerSession(...a),
}));
vi.mock("@/lib/auth", () => ({ authOptions: {} }));
vi.mock("@/lib/organization-credits", () => ({
  getOrganizationOwner: vi.fn(),
}));
vi.mock("@prisma/client", () => ({ AuthoritySignatoryRole: {} }));
vi.mock("@/lib/idempotency", () => ({
  withIdempotency: async (
    req: { text: () => Promise<string> },
    _scope: string,
    handler: (body: string) => Promise<Response>,
  ) => handler(await req.text()),
}));
vi.mock("@/lib/prisma", () => ({
  prisma: {
    report: { findUnique: mocks.reportFindUnique },
    user: { findUnique: mocks.userFindUnique },
    authorityFormInstance: {
      create: mocks.formCreate,
      findUnique: mocks.formFindUnique,
    },
    authorityFormSignature: {
      create: mocks.signatureCreate,
      createMany: mocks.signatureCreateMany,
    },
  },
}));

import { POST } from "../route";

function makeReq(body: Record<string, unknown> = { templateId: "t1" }) {
  return new NextRequest("http://localhost/api/reports/r1/authority-forms", {
    method: "POST",
    body: JSON.stringify(body),
    headers: { "content-type": "application/json" },
  });
}
const routeParams = { params: Promise.resolve({ id: "r1" }) };

function report(over: Record<string, unknown>) {
  return {
    id: "r1",
    userId: "u1",
    assignedManagerId: null,
    assignedAdminId: null,
    clientName: "Client",
    clientContactDetails: null,
    client: null,
    propertyAddress: "1 Test St",
    incidentDate: null,
    technicianFieldReport: null,
    user: {
      businessName: "Biz",
      businessLogo: null,
      businessABN: null,
      businessPhone: null,
      businessEmail: null,
      businessAddress: null,
    },
    ...over,
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  mocks.getServerSession.mockResolvedValue({ user: { id: "u1" } });
  mocks.userFindUnique.mockResolvedValue({ role: "ADMIN" });
  mocks.formCreate.mockResolvedValue({ id: "f1", template: { id: "t1" } });
  mocks.formFindUnique.mockResolvedValue({ id: "f1" });
  mocks.signatureCreate.mockResolvedValue({});
  mocks.signatureCreateMany.mockResolvedValue({ count: 1 });
});

describe("POST /api/reports/[id]/authority-forms client signatory email (RA-8960)", () => {
  it.each([
    ["Ph 0400 000 000, name+tag@example.com", "name+tag@example.com"],
    ["o'brien@example.com", "o'brien@example.com"],
  ])(
    "keeps the whole address from free text %j (default signature)",
    async (details, expected) => {
      mocks.reportFindUnique.mockResolvedValue(
        report({ clientContactDetails: details }),
      );

      const res = await POST(makeReq(), routeParams);

      expect(res.status).toBe(200);
      const data = mocks.signatureCreate.mock.calls[0][0].data;
      expect(data.signatoryRole).toBe("CLIENT");
      expect(data.signatoryEmail).toBe(expected);
    },
  );

  it("keeps the whole address when CLIENT is one of several signatory roles", async () => {
    mocks.reportFindUnique.mockResolvedValue(
      report({ clientContactDetails: "name+tag@example.com" }),
    );

    const res = await POST(
      makeReq({ templateId: "t1", signatoryRoles: ["CLIENT", "TECHNICIAN"] }),
      routeParams,
    );

    expect(res.status).toBe(200);
    const rows = mocks.signatureCreateMany.mock.calls[0][0].data;
    expect(rows[0].signatoryEmail).toBe("name+tag@example.com");
    expect(rows[1].signatoryEmail).toBeNull();
  });

  it("prefers the linked client record's email over the free-text line", async () => {
    mocks.reportFindUnique.mockResolvedValue(
      report({
        clientContactDetails: "someone-else@example.com",
        client: { email: "office+jobs@example.com" },
      }),
    );

    const res = await POST(makeReq(), routeParams);

    expect(res.status).toBe(200);
    expect(mocks.signatureCreate.mock.calls[0][0].data.signatoryEmail).toBe(
      "office+jobs@example.com",
    );
    // The route must ask the database for the linked client's email.
    const args = mocks.reportFindUnique.mock.calls[0][0];
    expect(args.include.client).toEqual({ select: { email: true } });
  });

  it.each([["name@example.com.au123"], ["'alice@example.com"]])(
    "stores no email, not part of it, for the free-text line %j",
    async (details) => {
      mocks.reportFindUnique.mockResolvedValue(
        report({ clientContactDetails: details }),
      );

      const res = await POST(makeReq(), routeParams);

      expect(res.status).toBe(200);
      expect(
        mocks.signatureCreate.mock.calls[0][0].data.signatoryEmail,
      ).toBeNull();
    },
  );

  it("stores no email when neither source holds one", async () => {
    mocks.reportFindUnique.mockResolvedValue(
      report({ clientContactDetails: "call 0400 000 000" }),
    );

    const res = await POST(makeReq(), routeParams);

    expect(res.status).toBe(200);
    expect(
      mocks.signatureCreate.mock.calls[0][0].data.signatoryEmail,
    ).toBeNull();
  });
});
