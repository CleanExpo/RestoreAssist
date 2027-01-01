/**
 * RA-8886 — PATCH /api/inspections/[id]/canonical must never save a client the
 * caller does not own.
 *
 * Before the fix the link helper wrote `body.clientId` onto the job and the
 * route's own client check ran afterwards, outside a transaction, so its 404
 * left the other business's client saved. These tests drive the real route and
 * the real helper against a small in-memory store and read the stored job
 * back, so they fail on "something was saved", not on a mock call shape.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";

type Row = Record<string, unknown>;

const store = {
  inspection: {} as Row,
  reports: [] as Row[],
  clients: [] as Row[],
  failNextInspectionUpdate: false,
};

function resetStore() {
  store.inspection = {
    id: "insp_1",
    userId: "user_a",
    reportId: null,
    clientId: null,
    claimNumber: null,
    insurerTemplateId: null,
    insurerProfileId: null,
  };
  store.reports = [
    { id: "rep_a", userId: "user_a", clientId: null },
    { id: "rep_b", userId: "user_b", clientId: null },
  ];
  store.clients = [
    { id: "client_a", userId: "user_a" },
    { id: "client_b", userId: "user_b" },
  ];
  store.failNextInspectionUpdate = false;
}

const prismaMock = {
  client: {
    findFirst: vi.fn(async ({ where }: { where: Row }) => {
      return (
        store.clients.find(
          (c) => c.id === where.id && c.userId === where.userId,
        ) ?? null
      );
    }),
  },
  report: {
    findFirst: vi.fn(async ({ where }: { where: Row }) => {
      return (
        store.reports.find(
          (r) => r.id === where.id && r.userId === where.userId,
        ) ?? null
      );
    }),
  },
  insurerProfile: { findFirst: vi.fn(async () => null) },
  inspection: {
    updateMany: vi.fn(
      async ({ where, data }: { where: Row; data: Row }) => {
        if (store.failNextInspectionUpdate && !("reportId" in data)) {
          store.failNextInspectionUpdate = false;
          throw new Error("simulated write failure");
        }
        const row = store.inspection;
        if (row.id !== where.id || row.userId !== where.userId) {
          return { count: 0 };
        }
        const or = where.OR as Row[] | undefined;
        if (or && !or.some((c) => row.reportId === c.reportId)) {
          return { count: 0 };
        }
        Object.assign(row, data);
        return { count: 1 };
      },
    ),
    findFirst: vi.fn(async () => ({ ...store.inspection })),
  },
  // Emulates a database transaction: a throw rolls every write back.
  $transaction: vi.fn(async (cb: (tx: unknown) => Promise<unknown>) => {
    const snapshot = JSON.parse(JSON.stringify(store.inspection));
    try {
      return await cb(prismaMock);
    } catch (err) {
      store.inspection = snapshot;
      throw err;
    }
  }),
};

vi.mock("@/lib/auth/own-records", () =>
  import("@/lib/auth/__tests__/helpers/own-records-current-member"),
);
vi.mock("next-auth", () => ({
  getServerSession: vi.fn(async () => ({ user: { id: "user_a" } })),
}));
vi.mock("@/lib/auth", () => ({ authOptions: {} }));
// A getter, so the store above is read when the route runs, not when the
// hoisted mock is first built.
vi.mock("@/lib/prisma", () => ({
  get prisma() {
    return prismaMock;
  },
}));
vi.mock("@/lib/auth/assert-tenancy", () => ({
  resolveInspectionWrite: vi.fn(async () => ({ ok: true, data: {} })),
}));
vi.mock("@/lib/insurer-profiles", () => ({
  isValidInsurerId: (id: string) => id === "valid_insurer",
}));

import { PATCH } from "../route";

function patch(body: Record<string, unknown>) {
  return new NextRequest("http://localhost/api/inspections/insp_1/canonical", {
    method: "PATCH",
    body: JSON.stringify(body),
    headers: { "content-type": "application/json" },
  });
}
const ctx = { params: Promise.resolve({ id: "insp_1" }) };

beforeEach(() => {
  resetStore();
});

describe("PATCH /api/inspections/[id]/canonical — client ownership (RA-8886)", () => {
  it("404s and saves nothing when a report link names another business's client", async () => {
    const res = await PATCH(
      patch({ reportId: "rep_a", clientId: "client_b" }),
      ctx,
    );
    expect(res.status).toBe(404);
    expect(store.inspection.clientId).toBeNull();
    expect(store.inspection.reportId).toBeNull();
  });

  it("404s and saves nothing when only another business's client is named", async () => {
    const res = await PATCH(patch({ clientId: "client_b" }), ctx);
    expect(res.status).toBe(404);
    expect(store.inspection.clientId).toBeNull();
  });

  it("the link helper alone refuses the foreign client even if the route did not (defence in depth)", async () => {
    const { linkInspectionToReport } = await import(
      "@/lib/canonical/link-report-inspection"
    );
    const result = await linkInspectionToReport(prismaMock as never, {
      inspectionId: "insp_1",
      reportId: "rep_a",
      userId: "user_a",
      clientId: "client_b",
    });
    expect(result.linked).toBe(false);
    expect(store.inspection.clientId).toBeNull();
    expect(store.inspection.reportId).toBeNull();
  });

  it("saves an owned client together with the report link", async () => {
    const res = await PATCH(
      patch({ reportId: "rep_a", clientId: "client_a" }),
      ctx,
    );
    expect(res.status).toBe(200);
    expect(store.inspection.clientId).toBe("client_a");
    expect(store.inspection.reportId).toBe("rep_a");
  });

  it("422s and saves nothing when the report is not the caller's", async () => {
    const res = await PATCH(
      patch({ reportId: "rep_b", clientId: "client_a" }),
      ctx,
    );
    expect(res.status).toBe(422);
    expect(store.inspection.clientId).toBeNull();
    expect(store.inspection.reportId).toBeNull();
  });

  it("an invalid insurer template saves nothing, including the report link", async () => {
    const res = await PATCH(
      patch({
        reportId: "rep_a",
        clientId: "client_a",
        insurerTemplateId: "not_an_insurer",
      }),
      ctx,
    );
    expect(res.status).toBe(400);
    expect(store.inspection.reportId).toBeNull();
    expect(store.inspection.clientId).toBeNull();
  });

  it("a failed second write rolls the report link back", async () => {
    store.failNextInspectionUpdate = true;
    const res = await PATCH(
      patch({ reportId: "rep_a", claimNumber: "CLM-1" }),
      ctx,
    );
    expect(res.status).toBeGreaterThanOrEqual(500);
    expect(store.inspection.reportId).toBeNull();
    expect(store.inspection.claimNumber).toBeNull();
  });

  it.each([
    { clientId: 0 },
    { clientId: ["client_a"] },
    { reportId: 0 },
    { reportId: { id: "rep_a" } },
  ])("400s and saves nothing for a malformed id (%j)", async (body) => {
    store.inspection.clientId = "client_a";
    const res = await PATCH(patch({ ...body, claimNumber: "CLM-9" }), ctx);
    expect(res.status).toBe(400);
    expect(store.inspection.clientId).toBe("client_a");
    expect(store.inspection.reportId).toBeNull();
    expect(store.inspection.claimNumber).toBeNull();
  });

  it.each([
    [{ clientId: "client_a" }, "client_a"],
    [{ clientId: null }, null],
    [{ reportId: "rep_a" }, "client_a"],
    [{ reportId: "rep_a", clientId: null }, null],
  ] as const)("resets texts when the client changes via %j", async (body, clientId) => {
    Object.assign(store.inspection, { clientId: "previous", smsUpdatesEnabled: true, smsConsentMobile: "+61412345678" });
    store.reports[0].clientId = "client_a";
    expect((await PATCH(patch(body), ctx)).status).toBe(200);
    expect(store.inspection).toMatchObject({ clientId, smsUpdatesEnabled: false, smsConsentMobile: null });
  });

  it("keeps texts enabled for the same client", async () => {
    Object.assign(store.inspection, { clientId: "client_a", smsUpdatesEnabled: true, smsConsentMobile: "+61412345678" });
    expect((await PATCH(patch({ clientId: "client_a" }), ctx)).status).toBe(200);
    expect(store.inspection).toMatchObject({ smsUpdatesEnabled: true, smsConsentMobile: "+61412345678" });
  });

  it("an empty clientId clears the client", async () => {
    store.inspection.clientId = "client_a";
    const res = await PATCH(patch({ clientId: "" }), ctx);
    expect(res.status).toBe(200);
    expect(store.inspection.clientId).toBeNull();
  });
});
