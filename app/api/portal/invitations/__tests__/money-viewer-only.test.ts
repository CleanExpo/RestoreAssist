/**
 * D-023 (founder ruling 22/11/2026): only a caller who may see money can create
 * a client link. A portal invitation is one: the login it creates shows the
 * client their approval amounts and invoices. The price rule here is the real one.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";

const { getServerSession, email } = vi.hoisted(() => ({ getServerSession: vi.fn(), email: vi.fn() }));
vi.mock("next-auth", () => ({ getServerSession: () => getServerSession() }));
vi.mock("@/lib/auth", () => ({ authOptions: {} }));
vi.mock("@/lib/portal/extend-and-email-invitation", () => ({
  extendAndEmailPortalInvitation: (...a: unknown[]) => email(...a),
}));
vi.mock("@/lib/prisma", () => ({
  prisma: {
    user: { findUnique: vi.fn() },
    client: { findFirst: vi.fn() },
    clientUser: { findUnique: vi.fn() },
    portalInvitation: { findMany: vi.fn(), findFirst: vi.fn(), create: vi.fn() },
    $transaction: vi.fn(),
  },
}));

import { prisma } from "@/lib/prisma";
import { GET, POST } from "../route";
import { POST as RESEND } from "../[id]/resend/route";

const p = prisma as unknown as Record<string, Record<string, ReturnType<typeof vi.fn>>> & {
  $transaction: ReturnType<typeof vi.fn>;
};
const row = (over: Record<string, unknown> = {}) => ({
  role: "USER",
  organizationId: "org_1",
  organizationLeftAt: null,
  organizationLeftId: null,
  organization: { ownerId: "owner_1" },
  ...over,
});
const REFUSED: [string, Record<string, unknown>][] = [
  ["a technician", row()],
  ["a removed member", row({ role: "MANAGER", organizationId: null, organization: null, organizationLeftId: "org_1" })],
];
const ALLOWED: [string, Record<string, unknown>][] = [
  ["a manager", row({ role: "MANAGER" })],
  ["the owner, whatever their role", row({ organization: { ownerId: "u_1" } })],
  ["a solo account", row({ organizationId: null, organization: null })],
];
const url = "http://localhost/api/portal/invitations";
const post = () =>
  POST(new NextRequest(url, { method: "POST", body: JSON.stringify({ clientId: "c_1" }) }));
const resend = () =>
  RESEND(new NextRequest(`${url}/inv_1/resend`, { method: "POST" }), {
    params: Promise.resolve({ id: "inv_1" }),
  });
const invitation = {
  id: "inv_1",
  token: "SECRET_TOKEN",
  email: "c@client.com.au",
  status: "PENDING",
  expiresAt: new Date(Date.now() + 86_400_000),
  createdAt: new Date(),
  client: { name: "Sam", email: "c@client.com.au" },
  user: { name: "A", businessName: "Acme", organizationId: "org_1" },
};

beforeEach(() => {
  vi.resetAllMocks();
  getServerSession.mockResolvedValue({ user: { id: "u_1" } });
  p.client.findFirst.mockResolvedValue({ id: "c_1", email: "c@client.com.au" });
  p.clientUser.findUnique.mockResolvedValue(null);
  p.portalInvitation.findFirst.mockResolvedValue(invitation);
  p.portalInvitation.findMany.mockResolvedValue([invitation]);
  p.$transaction.mockResolvedValue(invitation);
  email.mockResolvedValue({ ok: true, data: { expiresAt: invitation.expiresAt } });
});

describe("portal invitations are for callers who may see money", () => {
  it.each(REFUSED)("refuses %s: nothing created, nothing emailed", async (_who, user) => {
    p.user.findUnique.mockResolvedValue(user);
    const created = await post();
    const resent = await resend();
    expect([created.status, resent.status]).toEqual([403, 403]);
    expect((await created.json()).error.message).toMatch(/owner or manager/i);
    expect(p.$transaction).not.toHaveBeenCalled();
    expect(p.client.findFirst).not.toHaveBeenCalled();
    expect(email).not.toHaveBeenCalled();
  });

  it.each(REFUSED)("lists the history to %s without the link", async (_who, user) => {
    p.user.findUnique.mockResolvedValue(user);
    const res = await GET(new NextRequest(url));
    const text = await res.text();
    expect(res.status).toBe(200);
    expect(text).not.toContain("SECRET_TOKEN");
    const body = JSON.parse(text);
    expect(body.canInvite).toBe(false);
    expect(body.invitations[0]).toMatchObject({ id: "inv_1", status: "PENDING" });
  });

  it.each(ALLOWED)("lets %s create, resend and copy the link", async (_who, user) => {
    p.user.findUnique.mockResolvedValue(user);
    expect((await post()).status).toBe(201);
    expect((await resend()).status).toBe(200);
    const body = await (await GET(new NextRequest(url))).json();
    expect(body.canInvite).toBe(true);
    expect(body.invitations[0].token).toBe("SECRET_TOKEN");
  });
});
