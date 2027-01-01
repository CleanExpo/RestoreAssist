import { beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";

const mockSession = vi.fn();
vi.mock("next-auth", () => ({ getServerSession: (...a: unknown[]) => mockSession(...a) }));
vi.mock("@/lib/auth", () => ({ authOptions: {} }));
vi.mock("@/lib/rate-limiter", () => ({ applyRateLimit: vi.fn(async () => null) }));
const mockHasSub = vi.fn();
vi.mock("@/lib/billing/subscription-gate", () => ({
  hasActiveSubscription: (...a: unknown[]) => mockHasSub(...a),
}));
const mockAddon = vi.fn();
vi.mock("@/lib/entitlements", () => ({ requireAddon: (...a: unknown[]) => mockAddon(...a) }));
const mockDispatch = vi.fn();
vi.mock("@/lib/live-teacher/tools", () => ({
  dispatchTool: (...a: unknown[]) => mockDispatch(...a),
}));

import { POST } from "../route";

const req = (body: unknown) =>
  new NextRequest("http://localhost/api/live-teacher/live-tool", {
    method: "POST",
    body: JSON.stringify(body),
  });

beforeEach(() => {
  vi.clearAllMocks();
  mockSession.mockResolvedValue({ user: { id: "user-1" } });
  mockHasSub.mockResolvedValue(true);
  mockAddon.mockResolvedValue({ allowed: true });
});

describe("POST /api/live-teacher/live-tool", () => {
  it("runs check_room_gaps server-side through dispatchTool for the signed-in user", async () => {
    mockDispatch.mockResolvedValueOnce({ nextPrompt: "Bedroom 1: I still need the flooring type." });
    const res = await POST(req({ inspectionId: "insp-1", name: "check_room_gaps" }));
    expect(res.status).toBe(200);
    expect((await res.json()).data.nextPrompt).toContain("Bedroom 1");
    expect(mockDispatch).toHaveBeenCalledWith(
      "check_room_gaps",
      { inspectionId: "insp-1" },
      expect.objectContaining({ userId: "user-1" }),
    );
  });

  it("refuses any tool that is not read-only, so a live session can never write", async () => {
    for (const name of ["take_reading", "fill_scope_item", "flag_whs_hazard", ""]) {
      const res = await POST(req({ inspectionId: "insp-1", name }));
      expect(res.status).toBe(400);
    }
    expect(mockDispatch).not.toHaveBeenCalled();
  });

  it("returns 403 when the inspection belongs to someone else", async () => {
    mockDispatch.mockRejectedValueOnce(
      new Error('Live-Teacher tool "check_room_gaps" tenancy check failed (403): not owner'),
    );
    const res = await POST(req({ inspectionId: "insp-other", name: "check_room_gaps" }));
    expect(res.status).toBe(403);
  });

  it("rejects anonymous callers and inactive plans before running anything", async () => {
    mockSession.mockResolvedValueOnce(null);
    expect((await POST(req({ inspectionId: "insp-1", name: "check_room_gaps" }))).status).toBe(401);
    mockHasSub.mockResolvedValueOnce(false);
    expect((await POST(req({ inspectionId: "insp-1", name: "check_room_gaps" }))).status).toBe(402);
    expect(mockDispatch).not.toHaveBeenCalled();
  });
});
