/**
 * RA-1132f-3 — POST /api/live-teacher/hazard/confirm.
 * Writes a WHSIncident from a server-stored proposal only after the tech
 * confirms. Mocks auth, rate-limiter, prisma, and dispatchTool — no DB/keys.
 */
import { describe, it, expect, vi, beforeEach } from "vitest";
import { NextRequest } from "next/server";

vi.mock("@/lib/auth/own-records", () =>
  import("@/lib/auth/__tests__/helpers/own-records-current-member"),
);
vi.mock("next-auth", () => ({ getServerSession: vi.fn() }));
vi.mock("@/lib/auth", () => ({ authOptions: {} }));
vi.mock("@/lib/rate-limiter", () => ({
  applyRateLimit: vi.fn().mockResolvedValue(null),
}));

const findUnique = vi.fn();
const updateMany = vi.fn();
const update = vi.fn();
const incidentFindFirst = vi.fn();
const tx = {
  teacherToolCall: {
    updateMany: (...a: unknown[]) => updateMany(...a),
    update: (...a: unknown[]) => update(...a),
  },
};
vi.mock("@/lib/prisma", () => ({
  prisma: {
    teacherToolCall: { findUnique: (...a: unknown[]) => findUnique(...a) },
    wHSIncident: { findFirst: (...a: unknown[]) => incidentFindFirst(...a) },
    $transaction: (save: (t: unknown) => unknown) => save(tx),
  },
}));

// The real dispatcher runs saveWith after its access check; its own tests and
// the database test cover that.
const writeIncident = vi.fn();
const dispatchTool = vi.fn(
  async (_n: unknown, _a: unknown, ctx: { saveWith: (w: unknown) => unknown }) =>
    ctx.saveWith(writeIncident),
);
vi.mock("@/lib/live-teacher/tools", () => ({
  dispatchTool: (n: unknown, a: unknown, c: never) => dispatchTool(n, a, c),
}));

const access = vi.hoisted(() => vi.fn());
vi.mock("@/lib/auth/assert-tenancy", () => ({ assertInspectionTenancy: access }));

import { getServerSession } from "next-auth";
const mockSession = vi.mocked(getServerSession);

function req(body?: unknown): NextRequest {
  return new NextRequest("http://localhost/api/live-teacher/hazard/confirm", {
    method: "POST",
    body: body === undefined ? undefined : JSON.stringify(body),
    headers: { "Content-Type": "application/json" },
  });
}

const validProposal = {
  id: "tc-1",
  toolName: "flag_whs_hazard",
  // The job it was suggested on is the session's, whatever the model wrote.
  args: { inspectionId: "insp-model", source: "teacher_proactive", hazardType: "asbestos", severity: "HIGH" },
  result: { proposed: true },
  session: { userId: "user-1", inspectionId: "insp-1" },
};

beforeEach(() => {
  vi.clearAllMocks();
  mockSession.mockResolvedValue({ user: { id: "user-1" } } as never);
  findUnique.mockResolvedValue(validProposal);
  access.mockResolvedValue({ ok: true });
  updateMany.mockResolvedValue({ count: 1 });
  update.mockResolvedValue({});
  incidentFindFirst.mockImplementation(async ({ where }) => ({ id: where.id }));
  writeIncident.mockResolvedValue({ id: "whs-1" });
});

async function post(b?: unknown) {
  const { POST } = await import("../route");
  return POST(req(b));
}

describe("POST /api/live-teacher/hazard/confirm", () => {
  it("401 without a session", async () => {
    mockSession.mockResolvedValueOnce(null as never);
    expect((await post({ toolCallId: "tc-1" })).status).toBe(401);
    expect(dispatchTool).not.toHaveBeenCalled();
  });

  it("400 when toolCallId is missing", async () => {
    expect((await post({})).status).toBe(400);
  });

  it("404 when the proposal belongs to another user", async () => {
    findUnique.mockResolvedValueOnce({
      ...validProposal,
      session: { userId: "someone-else", inspectionId: "insp-1" },
    });
    expect((await post({ toolCallId: "tc-1" })).status).toBe(404);
    expect(dispatchTool).not.toHaveBeenCalled();
  });

  it("400 when the row is not a hazard proposal", async () => {
    findUnique.mockResolvedValueOnce({
      ...validProposal,
      toolName: "take_reading",
    });
    expect((await post({ toolCallId: "tc-1" })).status).toBe(400);
    expect(dispatchTool).not.toHaveBeenCalled();
  });

  it("returns the saved incident when the proposal is already confirmed", async () => {
    findUnique.mockResolvedValueOnce({
      ...validProposal,
      result: { proposed: false, confirmed: true, incidentId: "whs-0" },
    });
    const res = await post({ toolCallId: "tc-1" });
    expect(res.status).toBe(200);
    expect((await res.json()).data.incidentId).toBe("whs-0");
    expect(dispatchTool).not.toHaveBeenCalled();
    expect(access).toHaveBeenCalledWith(expect.anything(), "insp-1");

    access.mockResolvedValue({ ok: false, status: 404, reason: "Inspection not found" });
    findUnique.mockResolvedValueOnce({
      ...validProposal,
      result: { proposed: false, confirmed: true, incidentId: "whs-0" },
    });
    expect((await post({ toolCallId: "tc-1" })).status).toBe(404);
  });

  it("tells someone who has lost the job the same before and after it is confirmed", async () => {
    access.mockResolvedValue({ ok: false, status: 403, reason: "Not yours" });
    const told = [];
    for (const result of [
      { proposed: true },
      { proposed: false, confirmed: true, incidentId: "whs-0" },
      { proposed: false },
    ]) {
      findUnique.mockResolvedValueOnce({ ...validProposal, result });
      const res = await post({ toolCallId: "tc-1" });
      const { error } = await res.json();
      told.push([res.status, error.code, error.message]);
    }
    expect(told).toEqual(Array(3).fill([404, "NOT_FOUND", "Proposal not found"]));
    expect(dispatchTool).not.toHaveBeenCalled();
  });

  it("409 when the atomic claim loses the race", async () => {
    updateMany.mockResolvedValueOnce({ count: 0 });
    expect((await post({ toolCallId: "tc-1" })).status).toBe(409);
    expect(writeIncident).not.toHaveBeenCalled();
  });

  it("writes the incident from stored args (source=user_reported, real id) and confirms the row", async () => {
    const res = await post({ toolCallId: "tc-1" });
    expect(res.status).toBe(201);
    const json = await res.json();
    expect(json.data.incidentId).toBe("whs-1");

    // dispatched with the server's stored args, forced source + injected id.
    const [name, args, ctx] = dispatchTool.mock.calls[0];
    expect(writeIncident).toHaveBeenCalledWith(tx);
    expect(name).toBe("flag_whs_hazard");
    expect(args).toEqual({
      hazardType: "asbestos",
      severity: "HIGH",
      inspectionId: "insp-1",
      source: "user_reported",
    });
    expect(ctx).toEqual({ userId: "user-1", saveWith: expect.any(Function) });

    // the row is marked confirmed with the incident id.
    const finalUpdate = update.mock.calls.at(-1)?.[0];
    expect(finalUpdate.data.result).toEqual({
      proposed: false,
      confirmed: true,
      incidentId: "whs-1",
    });
  });

  it("answers with an error and confirms nothing when the write fails", async () => {
    writeIncident.mockRejectedValueOnce(new Error("write failed"));
    const res = await post({ toolCallId: "tc-1" });
    expect(res.status).toBeGreaterThanOrEqual(500);
    expect(update).not.toHaveBeenCalled();
  });

  it("gives the hazard as it is saved, whichever tap it is", async () => {
    const saved = { incidentType: "electrical", severity: "LOW", location: "Hall" };
    const hazard = { hazardType: "electrical", severity: "LOW", location: "Hall" };
    writeIncident.mockResolvedValue({ id: "whs-1", ...saved });
    incidentFindFirst.mockResolvedValue({ id: "whs-1", ...saved });
    const first = await post({ toolCallId: "tc-1" });
    expect(await first.json()).toEqual({ data: { incidentId: "whs-1", hazard } });
    findUnique.mockResolvedValueOnce({
      ...validProposal,
      result: { proposed: false, confirmed: true, incidentId: "whs-1" },
    });
    const again = await post({ toolCallId: "tc-1" });
    expect(again.status).toBe(200);
    expect(await again.json()).toEqual({ data: { incidentId: "whs-1", hazard } });
  });

  it("answers with an error when what was recorded cannot be read", async () => {
    incidentFindFirst.mockRejectedValue(new Error("db down"));
    findUnique.mockResolvedValueOnce({
      ...validProposal,
      result: { proposed: false, confirmed: true, incidentId: "whs-1" },
    });
    expect((await post({ toolCallId: "tc-1" })).status).toBe(500);
  });

  it("does not call a hazard recorded on this job once it is on another, or gone", async () => {
    const confirmed = { proposed: false, confirmed: true, incidentId: "whs-0" };
    incidentFindFirst.mockResolvedValue(null);
    findUnique.mockResolvedValueOnce({ ...validProposal, result: confirmed });
    const later = await post({ toolCallId: "tc-1" });
    // The tap that lost the race is told the same.
    updateMany.mockResolvedValueOnce({ count: 0 });
    findUnique
      .mockResolvedValueOnce(validProposal)
      .mockResolvedValueOnce({ result: confirmed });
    const lost = await post({ toolCallId: "tc-1" });
    for (const res of [later, lost]) {
      expect(res.status).toBe(409);
      expect((await res.json()).error.message).toMatch(/no longer on this job/);
    }
    expect(incidentFindFirst.mock.calls.map(([q]) => q.where)).toEqual(
      Array(2).fill({ id: "whs-0", inspectionId: "insp-1" }),
    );
  });

  it("422 when what was suggested is not enough to record", async () => {
    findUnique.mockResolvedValueOnce({ ...validProposal, args: { hazardType: "asbestos" } });
    expect((await post({ toolCallId: "tc-1" })).status).toBe(422);
    expect(dispatchTool).not.toHaveBeenCalled();
  });

  it("404 when the job is lost between the check and the write", async () => {
    const { ToolAccessError } = await import("@/lib/live-teacher/tools/access-error");
    dispatchTool.mockRejectedValueOnce(new ToolAccessError("lost"));
    const res = await post({ toolCallId: "tc-1" });
    expect(res.status).toBe(404);
    expect((await res.json()).error.message).toBe("Proposal not found");
  });
});
