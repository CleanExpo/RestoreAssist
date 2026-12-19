import { beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const { getServerSession, applyRateLimit, resolveTotalsReach } = vi.hoisted(() => ({
  getServerSession: vi.fn(),
  applyRateLimit: vi.fn(),
  resolveTotalsReach: vi.fn(),
}));
vi.mock("next-auth", () => ({ getServerSession: (...a: unknown[]) => getServerSession(...a) }));
vi.mock("@/lib/auth", () => ({ authOptions: {} }));
vi.mock("@/lib/rate-limiter", () => ({ applyRateLimit: (...a: unknown[]) => applyRateLimit(...a) }));
vi.mock("@/lib/auth/assert-tenancy", () => ({
  resolveTotalsReach: (...a: unknown[]) => resolveTotalsReach(...a),
}));
vi.mock("@/lib/api-errors", () => ({
  apiError: (_r: unknown, o: { message: string; status: number }) =>
    new Response(JSON.stringify({ error: o.message }), { status: o.status }),
  fromException: () => new Response("{}", { status: 500 }),
}));

const { userFindUnique, orgFindFirst, reportFindMany, empty } = vi.hoisted(() => ({
  userFindUnique: vi.fn(),
  orgFindFirst: vi.fn(),
  reportFindMany: vi.fn(),
  empty: { findMany: vi.fn(async () => []) },
}));
vi.mock("@/lib/prisma", () => ({
  prisma: {
    user: { findUnique: (...a: unknown[]) => userFindUnique(...a) },
    organization: { findFirst: (...a: unknown[]) => orgFindFirst(...a) },
    client: empty,
    report: { findMany: (...a: unknown[]) => reportFindMany(...a) },
    inspection: empty,
    invoice: empty,
    estimate: empty,
    invoiceLineItem: empty,
    invoicePayment: empty,
    creditNote: empty,
    jobAppointment: empty,
    moistureReading: empty,
    inspectionPhoto: empty,
  },
}));

import { GET } from "@/app/api/business/export/route";

const req = (q = "") => new NextRequest(`https://restoreassist.app/api/business/export${q}`);
const REACH_A = { AND: [{ OR: [{ user: { organizationId: "org-A" } }] }] };

beforeEach(() => {
  vi.clearAllMocks();
  applyRateLimit.mockResolvedValue(null);
  resolveTotalsReach.mockResolvedValue({ ok: true, data: REACH_A });
  reportFindMany.mockResolvedValue([]);
});

describe("GET /api/business/export", () => {
  it("401 without a session", async () => {
    getServerSession.mockResolvedValue(null);
    expect((await GET(req())).status).toBe(401);
  });

  it("refuses a member who is not the owner, before reading any record", async () => {
    getServerSession.mockResolvedValue({ user: { id: "tech-1" } });
    userFindUnique.mockResolvedValue({ organizationId: "org-A" });
    orgFindFirst.mockResolvedValue(null);
    const res = await GET(req());
    expect(res.status).toBe(403);
    expect(orgFindFirst).toHaveBeenCalledWith(
      expect.objectContaining({ where: { id: "org-A", ownerId: "tech-1" } }),
    );
    expect(reportFindMany).not.toHaveBeenCalled();
  });

  it("the owner gets a ZIP read through their own business filter only", async () => {
    getServerSession.mockResolvedValue({ user: { id: "owner-A" } });
    userFindUnique.mockResolvedValue({ organizationId: "org-A" });
    orgFindFirst.mockResolvedValue({ id: "org-A" });
    const res = await GET(req("?photos=0"));
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toBe("application/zip");
    const body = Buffer.from(await res.arrayBuffer());
    expect(body.subarray(0, 2).toString()).toBe("PK");
    expect(resolveTotalsReach).toHaveBeenCalledWith(expect.anything(), "read-financial");
    expect(reportFindMany).toHaveBeenCalled();
    for (const [args] of reportFindMany.mock.calls) {
      expect((args as { where: unknown }).where).toEqual(REACH_A);
    }
  });

  it("a sole trader with no organisation may export their own business", async () => {
    getServerSession.mockResolvedValue({ user: { id: "solo-1" } });
    userFindUnique.mockResolvedValue({ organizationId: null });
    const res = await GET(req("?photos=0"));
    expect(res.status).toBe(200);
    expect(orgFindFirst).not.toHaveBeenCalled();
    await res.arrayBuffer();
  });

  it("checks no plan, add-on or licence: a lapsed business can always export", () => {
    const src = readFileSync(join(__dirname, "../route.ts"), "utf8");
    for (const gate of [
      "payment-gate",
      "subscription-gate",
      "require-addon",
      "subscription-guard",
      "hasActiveSubscription",
      "requireAddon",
    ]) {
      expect(src.includes(`from "@/lib/${gate}`) || src.includes(`${gate}(`)).toBe(false);
    }
  });
});
