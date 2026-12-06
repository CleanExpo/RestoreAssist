/**
 * RA-8798: the SWMS and the job's make-safe list, together.
 *
 * The normal order on site is: record the hazard, make and sign the SWMS,
 * make the hazard safe, then attest stabilisation. Completing a make-safe item
 * is working to the signed SWMS, so it must not tell the person to sign again.
 * A hazard the signed SWMS does not cover must still show as changed.
 *
 * Real code under test: the make-safe PATCH route, the SWMS routes, the SWMS
 * owner, the view builder, the SWMS generator, the make-safe completion owner
 * and attestStabilisationGuard. Faked: the session, the rate limiter, the
 * tenancy helpers and the database, which is one in-memory job.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";
import { fakeSwmsDb } from "@/lib/swms/__tests__/fake-swms-db";

type Row = {
  action: string;
  applicable: boolean;
  completed: boolean;
  notes: string | null;
};

const world = vi.hoisted(() => ({
  db: null as unknown as ReturnType<
    typeof import("@/lib/swms/__tests__/fake-swms-db").fakeSwmsDb
  >,
  rows: [] as Row[],
  yearBuilt: 2015,
}));

const makeSafeAction = vi.hoisted(() => ({
  findMany: async ({ where }: { where?: { action?: { in: string[] } } }) =>
    world.rows
      .filter((r) => !where?.action || where.action.in.includes(r.action))
      .map((r) => ({ ...r })),
  upsert: async ({
    where,
    create,
    update,
  }: {
    where: { inspectionId_action: { action: string } };
    create: Row;
    update: Partial<Row>;
  }) => {
    const action = where.inspectionId_action.action;
    const found = world.rows.find((r) => r.action === action);
    if (found) {
      Object.assign(found, update);
      return { ...found };
    }
    world.rows.push({ ...create, action });
    return { ...create };
  },
}));

vi.mock("next-auth", () => ({
  getServerSession: async () => ({ user: { id: "owner_1" } }),
}));
vi.mock("@/lib/auth", () => ({ authOptions: {} }));
vi.mock("@/lib/rate-limiter", () => ({ applyRateLimit: async () => null }));
vi.mock("@/lib/prisma", () => ({
  prisma: {
    get swmsDraft() {
      return world.db.swmsDraft;
    },
    makeSafeAction,
    fireSmokeDamageAssessment: { findFirst: async () => null },
    user: {
      findUnique: async () => ({
        role: "ADMIN",
        isJuniorTechnician: false,
        name: "Olive Owner",
      }),
    },
    inspection: {
      findUnique: async () => ({
        id: "insp_1",
        claimType: "WATER",
        propertyPostcode: "4000",
        propertyCountry: "AU",
        propertyYearBuilt: world.yearBuilt,
        makeSafeActions: world.rows.map((r) => ({ ...r })),
        affectedAreas: [],
        whsIncidents: [],
      }),
    },
  },
}));
vi.mock("@/lib/auth/assert-tenancy", () => ({
  assertInspectionReadable: async () => ({ ok: true, data: { id: "insp_1" } }),
  assertInspectionAssignedWrite: async () => ({
    ok: true,
    data: { inspectionManyWhere: { id: "insp_1" } },
  }),
  writeWithinInspectionScope: async (
    _scope: unknown,
    _data: unknown,
    work: (tx: unknown) => unknown,
  ) => {
    const prisma = client as unknown as { user: unknown; inspection: unknown };
    return work({
      ...world.db,
      makeSafeAction,
      user: prisma.user,
      inspection: prisma.inspection,
      $queryRaw: async () => [],
    });
  },
}));

import { prisma as client } from "@/lib/prisma";
import { PATCH as MAKE_SAFE } from "../../make-safe/route";
import { GET, POST } from "../route";
import { POST as SIGN } from "../sign/route";
import { attestStabilisationGuard } from "@/lib/progress/guards/stabilisation";
import type { SwmsView } from "@/lib/swms/swms-view";

const ctx = { params: Promise.resolve({ id: "insp_1" }) };
const BASE = "http://localhost/api/inspections/insp_1";

function request(path: string, method: string, body?: unknown) {
  return new NextRequest(`${BASE}${path}`, {
    method,
    headers: { "content-type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
}

async function view(response: Response): Promise<SwmsView> {
  expect(response.status).toBe(200);
  return ((await response.json()) as { data: SwmsView }).data;
}
const read = async () => view(await GET(request("/swms", "GET"), ctx));
const save = async () => view(await POST(request("/swms", "POST"), ctx));
const sign = async (revision: string | null) =>
  view(await SIGN(request("/swms/sign", "POST", { revision }), ctx));

async function makeSafe(action: string, completed: boolean) {
  const response = await MAKE_SAFE(
    request("/make-safe", "PATCH", {
      actions: [{ action, applicable: true, completed }],
    }),
    ctx,
  );
  expect(response.status).toBe(200);
}

function guard() {
  const db = {
    swmsDraft: world.db.swmsDraft,
    makeSafeAction,
    inspection: { findUnique: async () => ({ claimType: "WATER" }) },
    fireSmokeDamageAssessment: { findFirst: async () => null },
    wHSIncident: { findMany: async () => [] },
    inspectionPhoto: { count: async () => 3 },
  };
  return attestStabilisationGuard(db as never, {
    inspectionId: "insp_1",
  } as never);
}

const categories = (v: SwmsView) => v.draft?.hazards.map((h) => h.category);

/** The standard list: power applies and is still live; the rest do not apply. */
function seed() {
  return [
    "power_isolated",
    "gas_isolated",
    "mould_containment",
    "water_stopped",
    "occupant_briefing",
  ].map((action) => ({
    action,
    applicable: action === "power_isolated",
    completed: false,
    notes: null,
  }));
}

async function createAndSign() {
  const draft = await save();
  expect(categories(draft)).toEqual(["slip", "electrical"]);
  return sign(draft.revision);
}

beforeEach(() => {
  world.db = fakeSwmsDb();
  world.rows = seed();
  world.yearBuilt = 2015;
});

describe("completing make-safe after signing (RA-8798)", () => {
  it("does not mark the signed SWMS as changed, and the step passes", async () => {
    const signed = await createAndSign();
    expect((await guard()).passed).toBe(false);

    await makeSafe("power_isolated", true);

    const after = await read();
    expect(after).toMatchObject({
      outOfDate: false,
      revision: signed.revision,
      signedAt: signed.signedAt,
    });
    // The signed text is untouched: it still lists the hazard it was signed for.
    expect(categories(after)).toEqual(["slip", "electrical"]);
    expect((await guard()).passed).toBe(true);
  });

  it("reopening the item the signed SWMS already covers is not a change", async () => {
    await createAndSign();
    await makeSafe("power_isolated", true);
    await makeSafe("power_isolated", false);
    expect((await read()).outOfDate).toBe(false);
  });

  it("a hazard the signed SWMS does not list still shows as changed", async () => {
    await createAndSign();
    await makeSafe("power_isolated", true);
    await makeSafe("gas_isolated", false);
    expect((await read()).outOfDate).toBe(true);
  });

  it("an unsigned SWMS still has to be updated after any change", async () => {
    await save();
    await makeSafe("power_isolated", true);
    expect((await read()).outOfDate).toBe(true);
  });
});

describe("the stabilisation step keeps its rule: a signature", () => {
  // The step asks only for a signature (Board evidence contract: signedAt not
  // null). This change does not alter that rule; the test pins it.
  it("a signed SWMS passes the step whatever the job page shows", async () => {
    await createAndSign();
    await makeSafe("power_isolated", true);
    world.yearBuilt = 1970;
    expect((await read()).outOfDate).toBe(true);
    expect((await guard()).passed).toBe(true);
  });
});
