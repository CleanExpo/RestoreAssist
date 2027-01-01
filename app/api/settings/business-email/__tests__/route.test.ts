/**
 * /api/settings/business-email — owner only, scoped to the owner's own
 * organisation (founder 17/12/2026).
 *
 * The organisation always comes from the signed-in user. A body that names
 * another organisation changes nothing there, a non-owner is refused, and the
 * response never carries a token.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";

const getServerSession = vi.fn();
const orgFindFirst = vi.fn();
const senderFindUnique = vi.fn();
const senderUpsert = vi.fn();
const senderUpdateMany = vi.fn();
const emailAuditFindMany = vi.fn();
const invoiceEmailFindMany = vi.fn();

vi.mock("next-auth", () => ({
  getServerSession: (...a: unknown[]) => getServerSession(...a),
}));
vi.mock("@/lib/auth", () => ({ authOptions: {} }));
vi.mock("@/lib/email/email-connection-tokens", () => ({
  decryptStoredToken: (v: string) => v,
  encryptTokenForStorage: (v: string) => v,
}));
vi.mock("@/lib/prisma", () => ({
  prisma: {
    organization: { findFirst: (...a: unknown[]) => orgFindFirst(...a) },
    businessEmailSender: {
      findUnique: (...a: unknown[]) => senderFindUnique(...a),
      upsert: (...a: unknown[]) => senderUpsert(...a),
      updateMany: (...a: unknown[]) => senderUpdateMany(...a),
    },
    emailAudit: { findMany: (...a: unknown[]) => emailAuditFindMany(...a) },
    invoiceEmail: { findMany: (...a: unknown[]) => invoiceEmailFindMany(...a) },
  },
}));

import { DELETE, GET, PUT } from "../route";

const OWNER_A = "owner-a";
const MEMBER_B = "member-b"; // belongs to org-b, owns nothing
const orgsByOwner: Record<string, string> = { [OWNER_A]: "org-a" };

function req(method: string, body?: unknown) {
  return new NextRequest("https://app.example.test/api/settings/business-email", {
    method,
    ...(body !== undefined
      ? { body: JSON.stringify(body), headers: { "content-type": "application/json" } }
      : {}),
  });
}

beforeEach(() => {
  vi.clearAllMocks();
  orgFindFirst.mockImplementation(async ({ where }: { where: { ownerId?: string } }) =>
    where?.ownerId && orgsByOwner[where.ownerId] ? { id: orgsByOwner[where.ownerId] } : null,
  );
  senderFindUnique.mockResolvedValue({
    displayName: "Firm A",
    businessEmail: "office@firm-a.example",
    replyTo: null,
    mode: "GOOGLE",
    status: "CONNECTED",
    connectedEmail: "office@firm-a.example",
    lastError: null,
    lastErrorAt: null,
  });
  senderUpsert.mockImplementation(async ({ create }: { create: Record<string, unknown> }) => ({
    ...create,
    mode: "PLATFORM",
    status: "NOT_CONNECTED",
  }));
  senderUpdateMany.mockResolvedValue({ count: 1 });
  emailAuditFindMany.mockResolvedValue([]);
  invoiceEmailFindMany.mockResolvedValue([]);
});

describe("business email settings", () => {
  it("refuses a signed-out caller", async () => {
    getServerSession.mockResolvedValue(null);
    expect((await GET(req("GET"))).status).toBe(401);
  });

  it("refuses someone who does not own a business, and touches nothing", async () => {
    getServerSession.mockResolvedValue({ user: { id: MEMBER_B } });
    expect((await GET(req("GET"))).status).toBe(403);
    expect((await PUT(req("PUT", { businessEmail: "x@y.example" }))).status).toBe(403);
    expect((await DELETE(req("DELETE"))).status).toBe(403);
    expect(senderUpsert).not.toHaveBeenCalled();
    expect(senderUpdateMany).not.toHaveBeenCalled();
    expect(senderFindUnique).not.toHaveBeenCalled();
  });

  it("writes to the owner's own organisation, whatever the body names", async () => {
    getServerSession.mockResolvedValue({ user: { id: OWNER_A } });
    const res = await PUT(
      req("PUT", {
        organizationId: "org-b",
        displayName: "Firm A",
        businessEmail: "Office@Firm-A.example",
      }),
    );
    expect(res.status).toBe(200);
    const call = senderUpsert.mock.calls[0][0];
    expect(call.where).toEqual({ organizationId: "org-a" });
    expect(call.create.organizationId).toBe("org-a");
    expect(call.create.businessEmail).toBe("office@firm-a.example");
    expect(JSON.stringify(call)).not.toContain("org-b");
  });

  it("rejects an invalid address", async () => {
    getServerSession.mockResolvedValue({ user: { id: OWNER_A } });
    const res = await PUT(req("PUT", { businessEmail: "not an email" }));
    expect(res.status).toBe(400);
    expect(senderUpsert).not.toHaveBeenCalled();
  });

  it("returns the settings without any token, and failures for the owner's business only", async () => {
    getServerSession.mockResolvedValue({ user: { id: OWNER_A } });
    const res = await GET(req("GET"));
    expect(res.status).toBe(200);
    const text = await res.text();
    expect(text).not.toMatch(/accessToken|refreshToken/);
    expect(senderFindUnique.mock.calls[0][0].where).toEqual({ organizationId: "org-a" });
    expect(senderFindUnique.mock.calls[0][0].select.accessToken).toBeUndefined();
    expect(emailAuditFindMany.mock.calls[0][0].where.user).toEqual({ organizationId: "org-a" });
    expect(invoiceEmailFindMany.mock.calls[0][0].where.invoice).toEqual({
      user: { organizationId: "org-a" },
    });
  });

  it("disconnects only the owner's mailbox", async () => {
    getServerSession.mockResolvedValue({ user: { id: OWNER_A } });
    const res = await DELETE(req("DELETE"));
    expect(res.status).toBe(200);
    expect(senderUpdateMany.mock.calls[0][0].where).toEqual({ organizationId: "org-a" });
    expect(senderUpdateMany.mock.calls[0][0].data.accessToken).toBeNull();
  });
});
