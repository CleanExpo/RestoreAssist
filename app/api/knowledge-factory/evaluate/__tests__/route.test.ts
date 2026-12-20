import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";

vi.mock("next-auth", () => ({ getServerSession: vi.fn() }));
vi.mock("@/lib/auth", () => ({ authOptions: {} }));
vi.mock("@/lib/rate-limiter", () => ({ applyRateLimit: vi.fn().mockResolvedValue(null) }));

import { getServerSession } from "next-auth";
import { applyRateLimit } from "@/lib/rate-limiter";
import { POST } from "../route";

const session = getServerSession as unknown as ReturnType<typeof vi.fn>;

function req(body: unknown, raw = false) {
  return new NextRequest("http://localhost/api/knowledge-factory/evaluate", {
    method: "POST",
    body: raw ? (body as string) : JSON.stringify(body),
    headers: { "content-type": "application/json" },
  });
}

const meth = {
  jurisdiction: "AU",
  facts: { clandestineSuspected: true, propertyUse: "residential", clandestineActivity: "use_only" },
};

beforeEach(() => {
  vi.clearAllMocks();
  vi.stubEnv("KNOWLEDGE_FACTORY_ENABLED", "true");
  session.mockResolvedValue({ user: { id: "user_1" } });
});
afterEach(() => vi.unstubAllEnvs());

describe("POST /api/knowledge-factory/evaluate", () => {
  it("is dark by default: 404 when the switch is off, before any auth or work", async () => {
    vi.stubEnv("KNOWLEDGE_FACTORY_ENABLED", "");
    const res = await POST(req(meth));
    expect(res.status).toBe(404);
    expect(session).not.toHaveBeenCalled();
  });

  it("refuses a signed-out caller", async () => {
    session.mockResolvedValue(null);
    expect((await POST(req(meth))).status).toBe(401);
  });

  it("rate-limits per user", async () => {
    await POST(req(meth));
    expect(applyRateLimit).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ key: "user_1" }));
  });

  it("returns the engine result for valid facts", async () => {
    const res = await POST(req(meth));
    expect(res.status).toBe(200);
    const { data } = await res.json();
    expect(data.stopWork.map((l: { itemType: string }) => l.itemType)).toContain("clan_hazard_assessment");
    expect(data.clearance.find((c: { itemType: string }) => c.itemType === "clan_validation_sampling").threshold).toBe(0.5);
  });

  it("rejects unknown facts, bad jurisdictions, object values and non-JSON", async () => {
    expect((await POST(req({ jurisdiction: "AU", facts: { notAFact: true } }))).status).toBe(400);
    expect((await POST(req({ jurisdiction: "US", facts: {} }))).status).toBe(400);
    expect((await POST(req({ jurisdiction: "AU", facts: { yearBuilt: { $gt: 1 } } }))).status).toBe(400);
    expect((await POST(req("{not json", true))).status).toBe(400);
  });
});
