import { describe, it, expect, vi, beforeEach } from "vitest";
import { NextRequest } from "next/server";

vi.mock("next-auth", () => ({ getServerSession: vi.fn() }));
vi.mock("@/lib/auth", () => ({ authOptions: {} }));
vi.mock("@/lib/portal/business-contact", () => ({ loadBusinessContactForJob: vi.fn() }));
vi.mock("@/lib/auth/assert-tenancy", () => ({
  assertInspectionTenancy: vi.fn(async () => ({ ok: true })),
}));
vi.mock("@/lib/email-send", () => ({ sendEmail: vi.fn(async () => "msg_portal_1") }));
vi.mock("@/lib/app-url", () => ({
  getAppUrl: vi.fn(() => "https://restoreassist.app"),
}));
vi.mock("@/lib/prisma", () => ({
  prisma: {
    inspection: { findUnique: vi.fn() },
    clientPortalAccount: {
      findFirst: vi.fn(),
      create: vi.fn(),
      update: vi.fn(),
    },
    auditLog: { create: vi.fn(async () => ({ id: "audit_1" })) },
  },
}));

import { getServerSession } from "next-auth";
import { assertInspectionTenancy } from "@/lib/auth/assert-tenancy";
import { sendEmail } from "@/lib/email-send";
import { loadBusinessContactForJob } from "@/lib/portal/business-contact";
import { prisma } from "@/lib/prisma";
import { POST } from "../route";

const mSession = getServerSession as unknown as ReturnType<typeof vi.fn>;
const mTenancy = assertInspectionTenancy as unknown as ReturnType<typeof vi.fn>;
const mEmail = sendEmail as unknown as ReturnType<typeof vi.fn>;
const p = prisma as unknown as {
  inspection: { findUnique: ReturnType<typeof vi.fn> };
  clientPortalAccount: {
    findFirst: ReturnType<typeof vi.fn>;
    create: ReturnType<typeof vi.fn>;
    update: ReturnType<typeof vi.fn>;
  };
  auditLog: { create: ReturnType<typeof vi.fn> };
};

const job = { userId: "creator", createdAt: new Date("2026-06-01T00:00:00Z") };

beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(loadBusinessContactForJob).mockResolvedValue({ name: "Acme Restore", phone: null });
  mSession.mockResolvedValue({ user: { id: "u_1" } });
  mTenancy.mockResolvedValue({ ok: true });
  p.inspection.findUnique.mockResolvedValue({
    ...job,
    propertyAddress: "12 Test St",
    inspectionNumber: "INSP-1",
    report: { client: { id: "c_1", email: "client@x.com", name: "Sam" } },
    user: { businessName: "Personal", organization: { name: "Acme Restore" } },
  });
  p.clientPortalAccount.findFirst.mockResolvedValue(null);
  p.clientPortalAccount.create.mockResolvedValue({ token: "NEWTOK" });
  p.clientPortalAccount.update.mockResolvedValue({});
});

const req = () =>
  new NextRequest("http://localhost/api/inspections/i1/client-portal-link", {
    method: "POST",
    // RA-7634: a forged Origin must not steer the emailed link; the URL comes
    // from the configured app URL.
    headers: { origin: "https://attacker.example" },
  });
const params = { params: Promise.resolve({ id: "i1" }) };

describe("POST /api/inspections/[id]/client-portal-link", () => {
  it("401 without a session", async () => {
    mSession.mockResolvedValueOnce(null);
    expect((await POST(req(), params)).status).toBe(401);
  });

  it("403 when tenancy fails", async () => {
    mTenancy.mockResolvedValueOnce({ ok: false, status: 403, reason: "no" });
    expect((await POST(req(), params)).status).toBe(403);
  });

  it("422 when the claim's client has no email", async () => {
    p.inspection.findUnique.mockResolvedValueOnce({
      report: { client: { id: "c_1", email: null } },
    });
    expect((await POST(req(), params)).status).toBe(422);
    expect(mEmail).not.toHaveBeenCalled();
  });

  it.each([
    "sample.client@example.com.au",
    "spine@example.com",
    "ext-1-xero-2@client.local",
  ])("refuses demo or reserved recipient %s before mint, send, or audit", async (email) => {
    p.inspection.findUnique.mockResolvedValueOnce({
      report: { client: { id: "c_1", email, name: "Sample" } },
    });

    const res = await POST(req(), params);
    expect(res.status).toBe(422);
    expect(mEmail).not.toHaveBeenCalled();
    expect(p.clientPortalAccount.findFirst).not.toHaveBeenCalled();
    expect(p.clientPortalAccount.create).not.toHaveBeenCalled();
    expect(p.clientPortalAccount.update).not.toHaveBeenCalled();
    expect(p.auditLog.create).not.toHaveBeenCalled();
  });

  it("uses inspection.client when report has no client (P3 spine)", async () => {
    p.inspection.findUnique.mockResolvedValueOnce({
      ...job,
      user: { businessName: null, organization: null },
      clientId: "c_spine",
      client: { id: "c_spine", email: "spine@restoreassist.com.au" },
      report: { client: null },
    });
    const res = await POST(req(), params);
    expect(res.status).toBe(200);
    expect(mEmail).toHaveBeenCalledWith(
      expect.objectContaining({ to: "spine@restoreassist.com.au" }),
    );
  });

  it("uses the original tenant's name and phone for the invite", async () => {
    vi.mocked(loadBusinessContactForJob).mockResolvedValueOnce({ name: "Original", phone: "07 5555 1234" });
    await POST(req(), params);
    expect(loadBusinessContactForJob).toHaveBeenCalledWith(job.userId, job.createdAt);
    expect(mEmail).toHaveBeenCalledWith(expect.objectContaining({
      subject: expect.stringContaining("Original"),
      html: expect.stringContaining("Questions? Call Original on 07 5555 1234."),
    }));
  });

  it("mints a token, emails the /portal link, returns it", async () => {
    const res = await POST(req(), params);
    expect(res.status).toBe(200);
    expect(p.clientPortalAccount.create).toHaveBeenCalled();
    const body = await res.json();
    expect(body.data.url).toBe("https://restoreassist.app/portal/NEWTOK");
    expect(body.data.emailed).toBe(true);
    expect(body.data.expiresAt).toEqual(expect.any(String));
    expect(mEmail).toHaveBeenCalledWith(
      expect.objectContaining({
        to: "client@x.com",
        subject: expect.stringContaining("Acme Restore"),
        html: expect.not.stringContaining("Questions? Call"),
      }),
    );
    expect(p.auditLog.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          action: "CLIENT_PORTAL_LINK_EMAILED",
        }),
      }),
    );
  });

  it("reuses an existing active token instead of minting a new one", async () => {
    p.clientPortalAccount.findFirst.mockResolvedValueOnce({ token: "OLDTOK" });
    const res = await POST(req(), params);
    expect(p.clientPortalAccount.create).not.toHaveBeenCalled();
    expect((await res.json()).data.url).toBe(
      "https://restoreassist.app/portal/OLDTOK",
    );
  });

  it("emails the real address when the Clients screen stored it encoded", async () => {
    p.inspection.findUnique.mockResolvedValueOnce({
      ...job,
      report: { client: { id: "c_1", email: "o&#x27;brien@restoreassist.com.au", name: "Pat" } },
    });
    expect((await POST(req(), params)).status).toBe(200);
    expect(mEmail).toHaveBeenCalledWith(
      expect.objectContaining({ to: "o'brien@restoreassist.com.au" }),
    );
  });

  it("does not claim the client was emailed without a provider receipt", async () => {
    mEmail.mockResolvedValueOnce(null);
    const res = await POST(req(), params);

    expect(res.status).toBe(200);
    expect((await res.json()).data.emailed).toBe(false);
  });
});
