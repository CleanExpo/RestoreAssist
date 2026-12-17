/**
 * Gap 3: consumables and receipts on a job. The tenancy gates are mocked to
 * their verdicts (proven in lib/auth tests); what is proven here is that this
 * route keeps every row, visit and photo inside the job it was given, and that
 * a technician never sees a price.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";

vi.mock("next-auth", () => ({ getServerSession: vi.fn() }));
vi.mock("@/lib/auth", () => ({ authOptions: {} }));

const gates = vi.hoisted(() => ({ jobs: new Set<string>(["job_a"]), money: true }));
vi.mock("@/lib/auth/assert-tenancy", () => {
  const verdict = async (_s: unknown, id: string) =>
    gates.jobs.has(id)
      ? { ok: true, data: { id, userId: "owner_1", workspaceId: null } }
      : { ok: false, status: 404, reason: "Inspection not found" };
  return {
    assertInspectionReadable: vi.fn(verdict),
    assertInspectionCapturable: vi.fn(verdict),
    assertInspectionTenancy: vi.fn(verdict),
  };
});
vi.mock("@/lib/auth/redact-money", () => ({ canSeeMoney: vi.fn(async () => gates.money) }));
vi.mock("@/lib/pricing/effective-pricing", () => ({
  resolveEffectivePricing: vi.fn(async () => ({
    customFields: JSON.stringify({ consumables: [{ name: "Bin bags", value: 12.5 }] }),
  })),
}));
vi.mock("@/lib/gst/resolve-user-gst", () => ({
  resolveUserGstTreatment: vi.fn(async () => ({ ratePercent: 10 })),
}));

type Row = Record<string, any>;
const db = vi.hoisted(() => ({
  usages: [] as Row[],
  receipts: [] as Row[],
  visits: [] as Row[],
  photos: [] as Row[],
}));
const match = (row: Row, where: Row) =>
  Object.entries(where).every(([k, v]) => row[k] === v);

vi.mock("@/lib/prisma", () => {
  const table = (rows: () => Row[], set: (r: Row[]) => void, prefix: string) => ({
    findMany: vi.fn(async ({ where }: any) => rows().filter((r) => match(r, where))),
    create: vi.fn(async ({ data }: any) => {
      const row = { id: `${prefix}_${rows().length + 1}`, billedInvoiceId: null, ...data };
      rows().push(row);
      return row;
    }),
    deleteMany: vi.fn(async ({ where }: any) => {
      const before = rows().length;
      set(rows().filter((r) => !match(r, where)));
      return { count: before - rows().length };
    }),
  });
  return {
    prisma: {
      jobConsumableUsage: table(() => db.usages, (r) => (db.usages = r), "u"),
      jobExpenseReceipt: table(() => db.receipts, (r) => (db.receipts = r), "r"),
      siteVisit: { findFirst: vi.fn(async ({ where }: any) => db.visits.find((v) => match(v, where)) ?? null) },
      inspectionPhoto: { findFirst: vi.fn(async ({ where }: any) => db.photos.find((p) => match(p, where)) ?? null) },
    },
  };
});

import { getServerSession } from "next-auth";
import { DELETE, GET, POST } from "../route";

const session = getServerSession as unknown as ReturnType<typeof vi.fn>;
const params = (id = "job_a") => ({ params: Promise.resolve({ id }) });
const post = (body: unknown, id = "job_a") =>
  POST(
    new NextRequest(`http://localhost/api/inspections/${id}/job-items`, {
      method: "POST",
      body: JSON.stringify(body),
      headers: { "content-type": "application/json" },
    }),
    params(id),
  );

beforeEach(() => {
  session.mockResolvedValue({ user: { id: "tech_1" } });
  gates.money = true;
  db.usages = [];
  db.receipts = [];
  db.visits = [{ id: "visit_a", inspectionId: "job_a" }, { id: "visit_b", inspectionId: "job_b" }];
  db.photos = [{ id: "photo_a", inspectionId: "job_a" }, { id: "photo_b", inspectionId: "job_b" }];
});

describe("POST", () => {
  it("records a consumable with the business's rate snapshotted", async () => {
    const res = await post({ kind: "consumable", name: "bin bags", quantity: 2, siteVisitId: "visit_a" });
    expect(res.status).toBe(201);
    expect(db.usages[0]).toMatchObject({ inspectionId: "job_a", unitRateCents: 1250, recordedById: "tech_1" });
  });

  it("refuses a job outside the caller's reach", async () => {
    const res = await post({ kind: "consumable", name: "Bin bags", quantity: 1 }, "job_b");
    expect(res.status).toBe(404);
    expect(db.usages).toHaveLength(0);
  });

  it("refuses a visit from another job", async () => {
    const res = await post({ kind: "consumable", name: "Bin bags", quantity: 1, siteVisitId: "visit_b" });
    expect(res.status).toBe(400);
    expect(db.usages).toHaveLength(0);
  });

  it("refuses a receipt photo from another job", async () => {
    const res = await post({ kind: "receipt", description: "Tip", amount: 50, photoId: "photo_b" });
    expect(res.status).toBe(400);
    expect(db.receipts).toHaveLength(0);
    expect((await post({ kind: "receipt", description: "Tip", amount: 50, photoId: "photo_a" })).status).toBe(201);
  });
});

describe("GET", () => {
  it("shows a technician what was used, never a price", async () => {
    await post({ kind: "consumable", name: "Bin bags", quantity: 2 });
    await post({ kind: "receipt", description: "Tip", amount: 50 });
    gates.money = false;
    const { data } = await (await GET(new NextRequest("http://localhost/x"), params())).json();
    expect(data.suggestions).toBeUndefined();
    expect(data.usages[0].unitRateCents).toBeUndefined();
    expect(data.receipts[0].amountCents).toBeUndefined();
    expect(data.consumables[0]).toEqual({ name: "Bin bags" });
  });

  it("gives the owner priced suggestions for unbilled items only", async () => {
    await post({ kind: "consumable", name: "Bin bags", quantity: 2 });
    await post({ kind: "receipt", description: "Tip", amount: 55 });
    db.usages.push({ id: "old", inspectionId: "job_a", name: "Bin bags", quantity: 9, unitRateCents: 1250, billedInvoiceId: "inv_1" });
    const { data } = await (await GET(new NextRequest("http://localhost/x"), params())).json();
    const ids = data.suggestions.lines.map((l: any) => l.sourceId);
    expect(ids).not.toContain("old");
    expect(data.suggestions.lines.find((l: any) => l.sourceKind === "consumable").total).toBe(2750);
  });
});

describe("DELETE", () => {
  it("removes an unbilled item on this job only, and never a billed one", async () => {
    db.usages.push(
      { id: "mine", inspectionId: "job_a", billedInvoiceId: null },
      { id: "other", inspectionId: "job_b", billedInvoiceId: null },
      { id: "billed", inspectionId: "job_a", billedInvoiceId: "inv_1" },
    );
    const del = (itemId: string) =>
      DELETE(new NextRequest(`http://localhost/x?kind=consumable&itemId=${itemId}`, { method: "DELETE" }), params());
    expect((await del("other")).status).toBe(409);
    expect((await del("billed")).status).toBe(409);
    expect((await del("mine")).status).toBe(200);
    expect(db.usages.map((u) => u.id)).toEqual(["other", "billed"]);
  });
});
