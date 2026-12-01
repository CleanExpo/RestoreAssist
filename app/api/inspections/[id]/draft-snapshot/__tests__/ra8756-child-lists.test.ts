/**
 * RA-8756: a draft save deletes only rows the form loaded and no longer holds,
 * for EVERY child list, not only moisture readings (B23 / RA-7860).
 *
 * Before this fix the route ran `scopeItem.deleteMany({ where: { inspectionId } })`
 * and recreated the form's checkbox lines with three fields, so a scope line
 * written on the Scope screen, by the equipment calculator or by AI scope
 * generation was destroyed with its quantity, unit, rate and clause. Affected
 * areas were deleted unless the payload named them, so an area added on
 * another screen after the form loaded was lost too.
 *
 * DB-free: the route runs against a mocked transaction and every delete it
 * issues is inspected. The behaviour on a real database is pinned in
 * ra8756-child-lists.integration.test.ts.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";

vi.mock("next-auth", () => ({ getServerSession: vi.fn() }));
vi.mock("@/lib/pulse/notify-client-change", () => ({ notifyClientDryingChange: vi.fn() }));
vi.mock("@/lib/auth", () => ({ authOptions: {} }));

const { resolveInspectionWrite, inspectionFindUnique, areaFindMany, scopeFindMany, transaction, tx } =
  vi.hoisted(() => {
    const tx = {
      inspection: { updateMany: vi.fn() },
      environmentalData: { deleteMany: vi.fn(), create: vi.fn() },
      moistureReading: { deleteMany: vi.fn(), createMany: vi.fn() },
      affectedArea: { deleteMany: vi.fn(), createMany: vi.fn(), updateMany: vi.fn() },
      scopeItem: { deleteMany: vi.fn(), createMany: vi.fn(), updateMany: vi.fn() },
      waterDamageClassification: { upsert: vi.fn() },
      auditLog: { create: vi.fn() },
      classification: { findFirst: vi.fn(), create: vi.fn(), update: vi.fn(), deleteMany: vi.fn() },
    };
    return {
      resolveInspectionWrite: vi.fn(),
      inspectionFindUnique: vi.fn(),
      areaFindMany: vi.fn(),
      scopeFindMany: vi.fn(),
      transaction: vi.fn(),
      tx,
    };
  });

vi.mock("@/lib/auth/assert-tenancy", () => ({ resolveInspectionWrite }));
vi.mock("@/lib/prisma", () => ({
  prisma: {
    inspection: { findUnique: inspectionFindUnique },
    affectedArea: { findMany: areaFindMany },
    scopeItem: { findMany: scopeFindMany },
    sketchRoom: { findMany: vi.fn().mockResolvedValue([]) },
    moistureReading: { findFirst: vi.fn().mockResolvedValue(null), findMany: vi.fn().mockResolvedValue([]) },
    environmentalData: { findFirst: vi.fn().mockResolvedValue(null), findMany: vi.fn().mockResolvedValue([]) },
    $transaction: transaction,
  },
}));

import { getServerSession } from "next-auth";
import { PUT } from "../route";

const LOADED_SCOPE = "c1a2b3c4d5e6f7g8h9i0scope"; // a stored cuid the form loaded
const NEW_SCOPE = "2f0d6c1e-3b4a-4c5d-8e9f-0a1b2c3d4e5f"; // a fresh client UUID
const LOADED_AREA = "c9a8b7c6d5e4f3g2h1i0area1";
const NEW_AREA = "7df236bb-358c-413f-95ed-86a8a648c4f0";

const area = (areaId: string) => ({
  id: areaId,
  roomZoneId: "Kitchen",
  affectedAreaSqm: 12,
  waterSource: "Clean Water",
  timeSinceLoss: 4,
});

function put(body: Record<string, unknown>) {
  return PUT(
    new NextRequest("http://localhost/api/inspections/insp_1/draft-snapshot", {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        environmentalData: null,
        moistureReadings: [],
        affectedAreas: [],
        scopeItems: [],
        ...body,
        baseIds: { moistureReadings: [], ...(body.baseIds as object) },
      }),
    }),
    { params: Promise.resolve({ id: "insp_1" }) },
  );
}

/** Every `where` a mocked deleteMany received. */
const deletes = (model: { deleteMany: { mock: { calls: unknown[][] } } }) =>
  model.deleteMany.mock.calls.map((call) => (call[0] as { where: Record<string, unknown> }).where);

/**
 * A delete is safe only when an explicit id list bounds it. A filter on the
 * job alone, or a `notIn`, also matches rows other screens wrote.
 */
function expectBounded(where: Record<string, unknown>, mayDelete: string[]) {
  const ids = where.id as { in?: string[]; notIn?: string[] } | undefined;
  expect(ids?.in, `unbounded delete: ${JSON.stringify(where)}`).toBeDefined();
  expect(ids!.in!.filter((rowId) => !mayDelete.includes(rowId))).toEqual([]);
}

beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(getServerSession).mockResolvedValue({ user: { id: "user_1" } } as never);
  resolveInspectionWrite.mockResolvedValue({
    ok: true,
    data: { inspectionWhere: { id: "insp_1" }, inspectionManyWhere: { id: "insp_1" } },
  });
  inspectionFindUnique.mockResolvedValue({ id: "insp_1", status: "DRAFT" });
  areaFindMany.mockResolvedValue([]);
  scopeFindMany.mockResolvedValue([]);
  tx.inspection.updateMany.mockResolvedValue({ count: 1 });
  tx.affectedArea.updateMany.mockResolvedValue({ count: 1 });
  tx.scopeItem.updateMany.mockResolvedValue({ count: 1 });
  transaction.mockImplementation(async (callback: (client: typeof tx) => unknown) => callback(tx));
});

describe("RA-8756 draft save: scope lines", () => {
  it("deletes no scope line the form did not load (scope screen, calculator, AI scope)", async () => {
    // The form loaded nothing of scope and holds nothing: every stored line was
    // written elsewhere and must survive.
    const res = await put({ baseIds: { scopeItems: [] } });
    expect(res.status).toBe(200);
    for (const where of deletes(tx.scopeItem)) expectBounded(where, []);
  });

  it("deletes nothing from scope when the client does not say what it loaded", async () => {
    const res = await put({});
    expect(res.status).toBe(200);
    for (const where of deletes(tx.scopeItem)) expectBounded(where, []);
  });

  it("removes a scope line the form loaded and the technician unticked, and nothing else", async () => {
    const res = await put({ baseIds: { scopeItems: [LOADED_SCOPE] } });
    expect(res.status).toBe(200);
    const wheres = deletes(tx.scopeItem);
    for (const where of wheres) expectBounded(where, [LOADED_SCOPE]);
    expect(wheres.flatMap((where) => (where.id as { in: string[] }).in)).toContain(LOADED_SCOPE);
  });

  it("updates a kept line in place and writes only the specification the form edits", async () => {
    scopeFindMany.mockResolvedValue([{ id: LOADED_SCOPE }]);
    const res = await put({
      baseIds: { scopeItems: [LOADED_SCOPE] },
      scopeItems: [{ id: LOADED_SCOPE, itemType: "demolish_drywall", description: "Demolish Drywall", specification: "1.2 m" }],
    });
    expect(res.status).toBe(200);
    for (const where of deletes(tx.scopeItem)) expectBounded(where, []);
    expect(tx.scopeItem.createMany).not.toHaveBeenCalled();
    expect(tx.scopeItem.updateMany).toHaveBeenCalledOnce();
    const update = tx.scopeItem.updateMany.mock.calls[0][0];
    expect(update.where).toMatchObject({ id: LOADED_SCOPE, inspectionId: "insp_1" });
    // quantity, unit, rate, clause, justification, rooms, flags: none written.
    expect(Object.keys(update.data)).toEqual(["specification"]);
  });

  it("leaves a kept line untouched when the save does not send a specification", async () => {
    scopeFindMany.mockResolvedValue([{ id: LOADED_SCOPE }]);
    const res = await put({
      baseIds: { scopeItems: [LOADED_SCOPE] },
      scopeItems: [{ id: LOADED_SCOPE, itemType: "demolish_drywall", description: "Demolish Drywall" }],
    });
    expect(res.status).toBe(200);
    expect(tx.scopeItem.createMany).not.toHaveBeenCalled();
    expect(tx.scopeItem.updateMany).not.toHaveBeenCalled();
  });

  it("creates a newly ticked line under its client id, so the next save keeps it", async () => {
    const res = await put({
      baseIds: { scopeItems: [NEW_SCOPE] },
      scopeItems: [{ id: NEW_SCOPE, itemType: "remove_carpet", description: "Remove Carpet", specification: null }],
    });
    expect(res.status).toBe(200);
    expect(tx.scopeItem.createMany).toHaveBeenCalledOnce();
    expect(tx.scopeItem.createMany.mock.calls[0][0].data).toEqual([
      expect.objectContaining({ id: NEW_SCOPE, itemType: "remove_carpet", inspectionId: "insp_1" }),
    ]);
  });

  it("refuses a scope line with no id as an out-of-date form, and changes nothing", async () => {
    // An older form sends lines without ids. Deleting nothing and creating them
    // would add a copy of every line on every save.
    const res = await put({
      scopeItems: [{ itemType: "remove_carpet", description: "Remove Carpet", specification: null }],
    });
    expect(res.status).toBe(409);
    expect(transaction).not.toHaveBeenCalled();
  });

  it("answers 409, and does not re-create it, when a kept line is deleted elsewhere during the save", async () => {
    scopeFindMany.mockResolvedValue([{ id: LOADED_SCOPE }]);
    tx.scopeItem.updateMany.mockResolvedValueOnce({ count: 0 });
    const res = await put({
      baseIds: { scopeItems: [LOADED_SCOPE] },
      scopeItems: [{ id: LOADED_SCOPE, itemType: "demolish_drywall", description: "Demolish Drywall", specification: "2 m" }],
    });
    expect(res.status).toBe(409);
    expect(tx.scopeItem.createMany).not.toHaveBeenCalled();
  });

  it("refuses the same scope line id twice", async () => {
    const line = { id: NEW_SCOPE, itemType: "remove_carpet", description: "Remove Carpet" };
    const res = await put({ baseIds: { scopeItems: [NEW_SCOPE] }, scopeItems: [line, line] });
    expect(res.status).toBe(400);
    expect(transaction).not.toHaveBeenCalled();
  });

  it("answers 422 when a new line's client id collides with a stored row", async () => {
    tx.scopeItem.createMany.mockRejectedValueOnce({ code: "P2002" });
    const res = await put({
      baseIds: { scopeItems: [NEW_SCOPE] },
      scopeItems: [{ id: NEW_SCOPE, itemType: "remove_carpet", description: "Remove Carpet" }],
    });
    expect(res.status).toBe(422);
    expect((await res.json()).error.message).toBe("Invalid scope item ID");
  });

  it("refuses a stored id this job does not hold", async () => {
    const res = await put({
      baseIds: { scopeItems: [] },
      scopeItems: [{ id: "c0therjobscope000000001", itemType: "remove_carpet", description: "Remove Carpet" }],
    });
    expect(res.status).toBe(422);
    expect(transaction).not.toHaveBeenCalled();
  });
});

describe("RA-8756 draft save: affected areas", () => {
  it("deletes no area the form did not load, even when it sends its own ids", async () => {
    areaFindMany.mockResolvedValue([{ id: LOADED_AREA }]);
    const res = await put({
      baseIds: { affectedAreas: [LOADED_AREA] },
      affectedAreas: [area(LOADED_AREA), area(NEW_AREA)],
    });
    expect(res.status).toBe(200);
    for (const where of deletes(tx.affectedArea)) expectBounded(where, []);
  });

  it("deletes nothing from areas when the client does not say what it loaded", async () => {
    const res = await put({ affectedAreas: [area(NEW_AREA)] });
    expect(res.status).toBe(200);
    for (const where of deletes(tx.affectedArea)) expectBounded(where, []);
  });

  it("deletes no area when the form holds none and loaded none", async () => {
    const res = await put({ baseIds: { affectedAreas: [] } });
    expect(res.status).toBe(200);
    for (const where of deletes(tx.affectedArea)) expectBounded(where, []);
  });

  it("removes an area the form loaded and the technician removed", async () => {
    const res = await put({ baseIds: { affectedAreas: [LOADED_AREA] } });
    expect(res.status).toBe(200);
    const wheres = deletes(tx.affectedArea);
    for (const where of wheres) expectBounded(where, [LOADED_AREA]);
    expect(wheres.flatMap((where) => (where.id as { in: string[] }).in)).toContain(LOADED_AREA);
  });

  it("refuses an area with no id as an out-of-date form, and changes nothing", async () => {
    const { id: _id, ...noId } = area(NEW_AREA);
    const res = await put({ affectedAreas: [noId] });
    expect(res.status).toBe(409);
    expect(transaction).not.toHaveBeenCalled();
  });

  it("answers 409, not 500, when a kept area is deleted elsewhere during the save", async () => {
    areaFindMany.mockResolvedValue([{ id: LOADED_AREA }]);
    tx.affectedArea.updateMany.mockResolvedValueOnce({ count: 0 });
    const res = await put({ baseIds: { affectedAreas: [LOADED_AREA] }, affectedAreas: [area(LOADED_AREA)] });
    expect(res.status).toBe(409);
  });
});
