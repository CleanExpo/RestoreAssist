/**
 * RA-8887 — POST /api/progress/[reportId]/init must not store an inspection
 * the caller cannot reach, or one that belongs to a different report.
 *
 * ClaimProgress.inspectionId is unique and is how the audit trail and the
 * lifecycle mirror find a job's progress row, with no owner filter. If business
 * B could claim business A's inspection id first, B would capture A's job
 * audit trail. These tests drive the real route and the real service against a
 * small in-memory store and read back what was stored.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";

type Row = Record<string, unknown>;

const store = {
  reports: [] as Row[],
  inspections: [] as Row[],
  claimProgress: [] as Row[],
};

function resetStore() {
  store.reports = [
    { id: "rep_a", userId: "user_a" },
    { id: "rep_a2", userId: "user_a" },
    { id: "rep_b", userId: "user_b" },
  ];
  store.inspections = [
    { id: "insp_a", userId: "user_a", reportId: "rep_a" },
    { id: "insp_a_other_report", userId: "user_a", reportId: "rep_a2" },
    { id: "insp_a_unlinked", userId: "user_a", reportId: null },
    { id: "insp_b", userId: "user_b", reportId: "rep_b" },
  ];
  store.claimProgress = [];
}

const prismaMock = {
  claimProgress: {
    findUnique: vi.fn(async ({ where }: { where: Row }) => {
      return store.claimProgress.find((c) => c.reportId === where.reportId) ?? null;
    }),
    create: vi.fn(async ({ data }: { data: Row }) => {
      const row = { id: `cp_${store.claimProgress.length + 1}`, ...data };
      store.claimProgress.push(row);
      return row;
    }),
  },
  inspection: {
    findFirst: vi.fn(async ({ where }: { where: Row }) => {
      return (
        store.inspections.find(
          (i) =>
            i.id === where.id &&
            (where.reportId === undefined || i.reportId === where.reportId),
        ) ?? null
      );
    }),
  },
};

vi.mock("next-auth", () => ({
  getServerSession: vi.fn(async () => ({ user: { id: "user_a", name: "A" } })),
}));
vi.mock("@/lib/auth", () => ({ authOptions: {} }));
vi.mock("@/lib/rate-limiter", () => ({
  applyRateLimit: vi.fn().mockResolvedValue(null),
}));
vi.mock("@/lib/csrf", () => ({ validateCsrf: vi.fn().mockReturnValue(null) }));
vi.mock("../_authority", () => ({
  resolveProgressAuthority: vi.fn(async () => ({ ok: true, role: "MANAGER" })),
}));
vi.mock("@/lib/idempotency", () => ({
  withIdempotency: async (
    request: { text: () => Promise<string> },
    _userId: string,
    cb: (raw: string) => Promise<unknown>,
  ) => cb(await request.text()),
}));
// A getter, so the store above is read when the route runs, not when the
// hoisted mock is first built.
vi.mock("@/lib/prisma", () => ({
  get prisma() {
    return prismaMock;
  },
}));
// Ownership is modelled by owner id only, which is the rule these tests pin.
vi.mock("@/lib/auth/assert-tenancy", () => ({
  assertReportTenancy: vi.fn(
    async (session: { user: { id: string } }, reportId: string) => {
      const r = store.reports.find(
        (x) => x.id === reportId && x.userId === session.user.id,
      );
      return r
        ? { ok: true, data: { id: r.id } }
        : { ok: false, status: 404, reason: "Report not found" };
    },
  ),
  assertInspectionTenancy: vi.fn(
    async (session: { user: { id: string } }, inspectionId: string) => {
      const i = store.inspections.find(
        (x) => x.id === inspectionId && x.userId === session.user.id,
      );
      return i
        ? { ok: true, data: { id: i.id } }
        : { ok: false, status: 404, reason: "Inspection not found" };
    },
  ),
}));

import { POST } from "../init/route";

function post(reportId: string, body: Record<string, unknown>) {
  return POST(
    new NextRequest(`http://localhost/api/progress/${reportId}/init`, {
      method: "POST",
      body: JSON.stringify(body),
      headers: { "content-type": "application/json" },
    }),
    { params: Promise.resolve({ reportId }) },
  );
}

beforeEach(() => {
  vi.clearAllMocks();
  resetStore();
});

describe("POST /api/progress/[reportId]/init — inspection ownership (RA-8887)", () => {
  it("404s and stores nothing for another business's inspection", async () => {
    const res = await post("rep_a", { inspectionId: "insp_b" });
    expect(res.status).toBe(404);
    expect(store.claimProgress).toHaveLength(0);
  });

  it("404s and stores nothing for the caller's own inspection that belongs to a different report", async () => {
    const res = await post("rep_a", { inspectionId: "insp_a_other_report" });
    expect(res.status).toBe(404);
    expect(store.claimProgress).toHaveLength(0);
  });

  it("404s and stores nothing for an inspection that is not linked to any report", async () => {
    const res = await post("rep_a", { inspectionId: "insp_a_unlinked" });
    expect(res.status).toBe(404);
    expect(store.claimProgress).toHaveLength(0);
  });

  it("404s and stores nothing for an inspection id that does not exist", async () => {
    const res = await post("rep_a", { inspectionId: "insp_nope" });
    expect(res.status).toBe(404);
    expect(store.claimProgress).toHaveLength(0);
  });

  it("stores the caller's own inspection that is linked to this report", async () => {
    const res = await post("rep_a", { inspectionId: "insp_a" });
    expect(res.status).toBe(201);
    expect(store.claimProgress).toHaveLength(1);
    expect(store.claimProgress[0]).toMatchObject({
      reportId: "rep_a",
      inspectionId: "insp_a",
    });
  });

  it.each([0, 1, false, ["insp_a"], { id: "insp_a" }])(
    "400s and stores nothing for a malformed inspectionId (%j)",
    async (inspectionId) => {
      const res = await post("rep_a", { inspectionId });
      expect(res.status).toBe(400);
      expect(store.claimProgress).toHaveLength(0);
    },
  );

  it("still starts progress when no inspection is named", async () => {
    const res = await post("rep_a", {});
    expect(res.status).toBe(201);
    expect(store.claimProgress[0]).toMatchObject({
      reportId: "rep_a",
      inspectionId: null,
    });
  });
});
