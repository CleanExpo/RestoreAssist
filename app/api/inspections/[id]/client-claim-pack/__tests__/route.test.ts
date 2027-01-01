import { beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";

const getServerSession = vi.fn();
vi.mock("next-auth", () => ({ getServerSession: (...a: unknown[]) => getServerSession(...a) }));
vi.mock("@/lib/auth", () => ({ authOptions: {} }));
const assertInspectionReadable = vi.fn();
vi.mock("@/lib/auth/assert-tenancy", () => ({
  assertInspectionReadable: (...a: unknown[]) => assertInspectionReadable(...a),
}));
const canSeeMoney = vi.fn();
vi.mock("@/lib/auth/redact-money", () => ({ canSeeMoney: (...a: unknown[]) => canSeeMoney(...a) }));
vi.mock("@/lib/gst/resolve-user-gst", () => ({
  resolveUserGstTreatment: vi.fn().mockResolvedValue({ country: "AU" }),
}));
const buildClientClaimPack = vi.fn();
vi.mock("@/lib/exports/client-claim-pack", () => ({
  buildClientClaimPack: (...a: unknown[]) => buildClientClaimPack(...a),
}));
vi.mock("@/lib/api-errors", () => ({
  apiError: (_r: unknown, o: { message: string; status: number }) =>
    new Response(JSON.stringify({ error: o.message }), { status: o.status }),
  fromException: () => new Response("{}", { status: 500 }),
}));

import { GET } from "../route";

const get = () =>
  GET(new NextRequest("http://localhost/api/inspections/insp_1/client-claim-pack"), {
    params: Promise.resolve({ id: "insp_1" }),
  });

beforeEach(() => {
  vi.clearAllMocks();
  getServerSession.mockResolvedValue({ user: { id: "owner_a" } });
  assertInspectionReadable.mockResolvedValue({ ok: true, data: { id: "insp_1", userId: "owner_a", workspaceId: null } });
  canSeeMoney.mockResolvedValue(true);
  buildClientClaimPack.mockResolvedValue({ buffer: Buffer.from("PK"), fileName: "Claim pack nir-1.zip", missing: [] });
});

describe("GET /api/inspections/[id]/client-claim-pack", () => {
  it("downloads the pack as a private zip, never indexed", async () => {
    const res = await get();
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toBe("application/zip");
    expect(res.headers.get("content-disposition")).toContain("Claim pack nir-1.zip");
    expect(res.headers.get("cache-control")).toBe("private, no-store");
    expect(res.headers.get("x-robots-tag")).toContain("noindex");
    expect(buildClientClaimPack).toHaveBeenCalledWith("insp_1", "AU");
  });

  it("another business's job is not found, and nothing is built", async () => {
    assertInspectionReadable.mockResolvedValue({ ok: false, status: 404, reason: "Inspection not found" });
    const res = await get();
    expect(res.status).toBe(404);
    expect(buildClientClaimPack).not.toHaveBeenCalled();
  });

  it("a technician cannot download invoices in a pack", async () => {
    canSeeMoney.mockResolvedValue(false);
    const res = await get();
    expect(res.status).toBe(403);
    expect(buildClientClaimPack).not.toHaveBeenCalled();
  });

  it("401 without a session", async () => {
    getServerSession.mockResolvedValue(null);
    expect((await get()).status).toBe(401);
    expect(buildClientClaimPack).not.toHaveBeenCalled();
  });
});
