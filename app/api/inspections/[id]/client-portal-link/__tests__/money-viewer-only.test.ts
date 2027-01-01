/**
 * D-023 (founder ruling 22/11/2026): only a caller who may see money can create
 * a client link. The client portal shows "Amount owing", so a technician who
 * created the job must not be handed its link. The price rule here is the real one.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";

const { getServerSession, sendEmail } = vi.hoisted(() => ({
  getServerSession: vi.fn(),
  sendEmail: vi.fn(),
}));
vi.mock("next-auth", () => ({ getServerSession: () => getServerSession() }));
vi.mock("@/lib/auth", () => ({ authOptions: {} }));
vi.mock("@/lib/auth/assert-tenancy", () => ({
  assertInspectionTenancy: vi.fn(async () => ({ ok: true })),
}));
vi.mock("@/lib/portal/business-contact", () => ({
  loadBusinessContactForJob: vi.fn(async () => ({ name: "Acme", phone: null })),
}));
vi.mock("@/lib/email-send", () => ({ sendEmail: (...a: unknown[]) => sendEmail(...a) }));
vi.mock("@/lib/app-url", () => ({ getAppUrl: () => "https://restoreassist.app" }));
vi.mock("@/lib/prisma", () => ({
  prisma: {
    user: { findUnique: vi.fn() },
    inspection: { findUnique: vi.fn() },
    clientPortalAccount: { findFirst: vi.fn(), create: vi.fn(), update: vi.fn() },
    auditLog: { create: vi.fn() },
  },
}));

import { prisma } from "@/lib/prisma";
import { POST } from "../route";

const p = prisma as unknown as Record<string, Record<string, ReturnType<typeof vi.fn>>>;
const row = (over: Record<string, unknown> = {}) => ({
  role: "USER",
  organizationId: "org_1",
  organizationLeftAt: null,
  organizationLeftId: null,
  organization: { ownerId: "owner_1" },
  ...over,
});
const call = () =>
  POST(new NextRequest("http://localhost/api/inspections/i1/client-portal-link", { method: "POST" }), {
    params: Promise.resolve({ id: "i1" }),
  });

beforeEach(() => {
  vi.clearAllMocks();
  getServerSession.mockResolvedValue({ user: { id: "u_1" } });
  sendEmail.mockResolvedValue("msg_1");
  p.inspection.findUnique.mockResolvedValue({
    userId: "u_1",
    createdAt: new Date(),
    propertyAddress: "12 Test St",
    inspectionNumber: "INSP-1",
    client: null,
    // The portal opens on the report's client.
    report: { client: { id: "c_1", email: "client@restoreassist.com.au", name: "Sam" } },
  });
  p.clientPortalAccount.findFirst.mockResolvedValue({ id: "acc_1", token: "SECRET_TOKEN" });
});

describe("POST /api/inspections/[id]/client-portal-link is for callers who may see money", () => {
  it.each([
    ["a technician who created the job", row()],
    ["a removed member", row({ role: "MANAGER", organizationId: null, organization: null, organizationLeftId: "org_1" })],
  ])("refuses %s before any read, change or email", async (_who, user) => {
    p.user.findUnique.mockResolvedValue(user);
    const res = await call();
    const text = await res.text();
    expect(res.status).toBe(403);
    expect(text).toMatch(/owner or manager/i);
    expect(text).not.toContain("SECRET_TOKEN");
    for (const fn of [
      p.inspection.findUnique,
      p.clientPortalAccount.findFirst,
      p.clientPortalAccount.create,
      p.clientPortalAccount.update,
      p.auditLog.create,
      sendEmail,
    ]) {
      expect(fn).not.toHaveBeenCalled();
    }
  });

  it.each([
    ["a manager", row({ role: "MANAGER" })],
    ["the owner, whatever their role", row({ organization: { ownerId: "u_1" } })],
    ["a solo account", row({ organizationId: null, organization: null })],
  ])("lets %s send it", async (_who, user) => {
    p.user.findUnique.mockResolvedValue(user);
    const res = await call();
    expect(res.status).toBe(200);
    expect((await res.json()).data.url).toContain("SECRET_TOKEN");
  });
});
