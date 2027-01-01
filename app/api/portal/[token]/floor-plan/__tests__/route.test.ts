import { describe, it, expect, vi, beforeEach } from "vitest";
import { NextRequest } from "next/server";

const upload = vi.hoisted(() => vi.fn());

vi.mock("@/lib/portal/lookup-portal-account", () => ({ lookupPortalAccount: vi.fn() }));
vi.mock("@/lib/rate-limiter", () => ({ applyRateLimit: vi.fn(async () => null) }));
vi.mock("@/lib/auth/botid", () => ({ verifyBotId: vi.fn(async () => ({ ok: true })) }));
vi.mock("@/lib/csrf", () => ({ validateCsrf: vi.fn(() => null) }));
vi.mock("@/lib/supabase-server", () => ({
  getSupabaseServerClient: () => ({ storage: { from: () => ({ upload }) } }),
}));
vi.mock("@/lib/prisma", () => ({
  prisma: {
    inspection: { findFirst: vi.fn() },
    clientPlanSubmission: { create: vi.fn() },
  },
}));

import { lookupPortalAccount } from "@/lib/portal/lookup-portal-account";
import { prisma } from "@/lib/prisma";
import { CLIENT_PLAN_CONSENT_STATEMENT } from "@/lib/property/client-plan";
import { POST } from "../route";

const mLookup = lookupPortalAccount as unknown as ReturnType<typeof vi.fn>;
const p = prisma as unknown as {
  inspection: { findFirst: ReturnType<typeof vi.fn> };
  clientPlanSubmission: { create: ReturnType<typeof vi.fn> };
};

const png = `data:image/png;base64,${Buffer.concat([
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
  Buffer.alloc(24),
]).toString("base64")}`;

const post = (body: unknown) =>
  new NextRequest("http://localhost/api/portal/tok/floor-plan", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
const params = { params: Promise.resolve({ token: "tok" }) };

beforeEach(() => {
  vi.clearAllMocks();
  mLookup.mockResolvedValue({
    id: "acct-1",
    clientId: "c_1",
    inspectionId: null,
    accessMode: "INTERACTIVE",
  });
  p.inspection.findFirst.mockResolvedValue({ id: "insp_1" });
  p.clientPlanSubmission.create.mockResolvedValue({ id: "cps_1" });
  upload.mockResolvedValue({ error: null });
});

describe("POST /api/portal/[token]/floor-plan", () => {
  it("refuses without the consent tick, before storing anything", async () => {
    const res = await POST(post({ image: png, name: "Jo Homeowner", consent: false }), params);
    expect(res.status).toBe(422);
    expect(upload).not.toHaveBeenCalled();
    expect(p.clientPlanSubmission.create).not.toHaveBeenCalled();
  });

  it("refuses a 'consent' that is only truthy, not an explicit tick", async () => {
    const res = await POST(post({ image: png, name: "Jo Homeowner", consent: "yes" }), params);
    expect(res.status).toBe(422);
  });

  it("refuses without the person's name", async () => {
    const res = await POST(post({ image: png, name: " ", consent: true }), params);
    expect(res.status).toBe(422);
    expect(upload).not.toHaveBeenCalled();
  });

  it("404s on a view-only or dead link", async () => {
    mLookup.mockResolvedValueOnce({ id: "a", clientId: "c", inspectionId: null, accessMode: "READ_ONLY" });
    const res = await POST(post({ image: png, name: "Jo", consent: true }), params);
    expect(res.status).toBe(404);
  });

  it("stores the plan privately and records the exact consent words, name and time", async () => {
    const res = await POST(post({ image: png, name: "Jo Homeowner", consent: true }), params);
    expect(res.status).toBe(201);
    expect(upload.mock.calls[0][0]).toMatch(/^inspections\/insp_1\/client-plans\/[0-9a-f]{64}\.png$/);
    const data = p.clientPlanSubmission.create.mock.calls[0][0].data;
    expect(data.consentStatement).toBe(CLIENT_PLAN_CONSENT_STATEMENT);
    expect(data.consentGivenByName).toBe("Jo Homeowner");
    expect(data.consentGivenAt).toBeInstanceOf(Date);
    expect(data.portalAccountId).toBe("acct-1");
  });

  it("finds the job from the token's client, never from the request body", async () => {
    await POST(post({ image: png, name: "Jo", consent: true, inspectionId: "someone-elses" }), params);
    expect(p.inspection.findFirst).toHaveBeenCalledWith(
      expect.objectContaining({ where: { report: { clientId: "c_1" } } }),
    );
  });
});
