/**
 * RA-8798: the real SWMS routes, driven end to end, satisfy the Claims page
 * step "Attest stabilisation".
 *
 * Real code under test: the three route handlers, the SWMS owner
 * (lib/swms/sign-swms.ts), the view builder, the SWMS generator, the role
 * rule and attestStabilisationGuard. Faked: the session, the rate limiter,
 * the tenancy helpers (proven against role combinations in lib/auth) and the
 * database, which is one in-memory job.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";
import { fakeSwmsDb } from "@/lib/swms/__tests__/fake-swms-db";

const world = vi.hoisted(() => ({
  db: null as unknown as ReturnType<
    typeof import("@/lib/swms/__tests__/fake-swms-db").fakeSwmsDb
  >,
  sessionUserId: "owner_1" as string | null,
  readable: true,
  writable: true,
  viaAssignment: false,
  /** False: the reach was lost between the check and the write. */
  scopeHolds: true,
  tenancyCalls: [] as string[],
  gasIsolated: true,
  /** Another request's change that commits before this write claims the job. */
  beforeWork: null as null | (() => void),
  /** Times a write committed its change to the job row itself. */
  parentBumps: 0,
  /** Reads made through the transaction, and rows it locked. */
  txReads: [] as string[],
  locks: [] as unknown[],
  country: "AU",
  timezone: "Australia/Sydney",
  users: {
    owner_1: { role: "ADMIN", isJuniorTechnician: false, name: "Olive Owner" },
    tech_1: { role: "USER", isJuniorTechnician: false, name: "Terry Tech" },
    junior_1: { role: "USER", isJuniorTechnician: true, name: "Jo Junior" },
    manager_1: { role: "MANAGER", isJuniorTechnician: false, name: "Mia Manager" },
  } as Record<string, { role: string; isJuniorTechnician: boolean; name: string }>,
}));

vi.mock("next-auth", () => ({
  getServerSession: async () =>
    world.sessionUserId ? { user: { id: world.sessionUserId } } : null,
}));
vi.mock("@/lib/auth", () => ({ authOptions: {} }));
vi.mock("@/lib/rate-limiter", () => ({ applyRateLimit: async () => null }));
vi.mock("@/lib/prisma", () => ({
  prisma: {
    get swmsDraft() {
      return world.db.swmsDraft;
    },
    get auditLog() {
      return world.db.auditLog;
    },
    user: {
      findUnique: async ({ where }: { where: { id: string } }) =>
        world.users[where.id] ?? null,
    },
    inspection: {
      // What the SWMS generator reads. Gas not isolated adds a hazard.
      findUnique: async () => ({
        id: "insp_1",
        propertyPostcode: "4000",
        propertyCountry: "AU",
        propertyYearBuilt: 2015,
        makeSafeActions: [
          { action: "power_isolated", applicable: true, completed: true },
          { action: "gas_isolated", applicable: true, completed: world.gasIsolated },
        ],
        affectedAreas: [],
        whsIncidents: [],
        user: {
          organization: { country: world.country, timezone: world.timezone },
        },
      }),
    },
  },
}));
vi.mock("@/lib/auth/assert-tenancy", () => {
  const refused = { ok: false as const, status: 404 as const, reason: "Inspection not found" };
  return {
    assertInspectionReadable: async () => {
      world.tenancyCalls.push("read");
      return world.readable ? { ok: true, data: { id: "insp_1" } } : refused;
    },
    assertInspectionAssignedWrite: async () => {
      world.tenancyCalls.push("assigned-write");
      return world.writable
        ? {
            ok: true,
            data: {
              inspectionWhere: { id: "insp_1" },
              inspectionManyWhere: { id: "insp_1" },
              childInspectionFilter: { id: "insp_1" },
              viaAssignment: world.viaAssignment,
            },
          }
        : refused;
    },
    writeWithinInspectionScope: async (
      _scope: unknown,
      _data: unknown,
      work: (tx: unknown) => unknown,
    ) => {
      world.tenancyCalls.push("scoped-write");
      if (!world.scopeHolds) return null;
      const prisma = client as unknown as {
        user: { findUnique: (args: unknown) => unknown };
        inspection: { findUnique: (args: unknown) => unknown };
      };
      const tx = {
        swmsDraft: world.db.swmsDraft,
        auditLog: world.db.auditLog,
        user: {
          findUnique: (args: unknown) => {
            world.txReads.push("user");
            return prisma.user.findUnique(args);
          },
        },
        inspection: {
          findUnique: (args: unknown) => {
            world.txReads.push("inspection");
            return prisma.inspection.findUnique(args);
          },
        },
        $queryRaw: async (_sql: unknown, ...values: unknown[]) => {
          world.locks.push(...values);
          return [];
        },
      };
      world.beforeWork?.();
      world.beforeWork = null;
      // Like the real one: the job row change commits only if the work resolves.
      const result = await work(tx);
      world.parentBumps += 1;
      return result;
    },
  };
});
vi.mock("@/lib/compliance/make-safe-list", () => ({
  loadMakeSafeCompletion: async () => ({
    kind: "standard",
    open: [],
    items: [],
    history: [],
  }),
}));

import { prisma as client } from "@/lib/prisma";
import { GET, POST } from "../route";
import { POST as SIGN } from "../sign/route";
import { attestStabilisationGuard } from "@/lib/progress/guards/stabilisation";
import { swmsRevision } from "@/lib/swms/sign-swms";
import type { SwmsView } from "@/lib/swms/swms-view";

const ctx = { params: Promise.resolve({ id: "insp_1" }) };
const URL_BASE = "http://localhost/api/inspections/insp_1/swms";

function post(url: string, body?: unknown) {
  return new NextRequest(url, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
}
const read = () => GET(new NextRequest(URL_BASE), ctx);
const save = (body?: unknown) => POST(post(URL_BASE, body), ctx);
const sign = (body?: unknown) => SIGN(post(`${URL_BASE}/sign`, body), ctx);

async function view(response: Response): Promise<SwmsView> {
  return ((await response.json()) as { data: SwmsView }).data;
}
async function errorCode(response: Response): Promise<string | undefined> {
  const json = (await response.json()) as { error?: { code?: string } };
  return json.error?.code;
}

/** The guard exactly as the transition route runs it, on the same rows. */
function guard() {
  const guardDb = {
    swmsDraft: world.db.swmsDraft,
    wHSIncident: { findMany: async () => [] },
    inspectionPhoto: { count: async () => 3 },
  };
  return attestStabilisationGuard(guardDb as never, {
    inspectionId: "insp_1",
  } as never);
}

beforeEach(() => {
  world.db = fakeSwmsDb();
  world.sessionUserId = "owner_1";
  world.readable = true;
  world.writable = true;
  world.viaAssignment = false;
  world.scopeHolds = true;
  world.tenancyCalls = [];
  world.gasIsolated = true;
  world.beforeWork = null;
  world.parentBumps = 0;
  world.txReads = [];
  world.locks = [];
  world.country = "AU";
  world.timezone = "Australia/Sydney";
  world.users.tech_1.isJuniorTechnician = false;
});

describe("create, sign, then Attest stabilisation passes (acceptance 1)", () => {
  it("walks the whole path through the real routes", async () => {
    const before = await guard();
    expect(before.passed).toBe(false);
    expect(before.reason).toBe(
      "SwmsDraft must be signed before stabilisation attestation",
    );

    const empty = await view(await read());
    expect(empty).toMatchObject({ exists: false, canEdit: true, canSign: true });

    const created = await save();
    expect(created.status).toBe(200);
    const draftView = await view(created);
    expect(draftView).toMatchObject({ exists: true, signedAt: null, outOfDate: false });
    expect(draftView.draft?.hazards.map((h) => h.category)).toEqual(["slip"]);
    expect((await guard()).passed).toBe(false);

    const signed = await sign({ revision: draftView.revision });
    expect(signed.status).toBe(200);
    const signedView = await view(signed);
    expect(signedView.signedByName).toBe("Olive Owner");
    expect(signedView.signedAt).toBe(world.db.state.row?.signedAt?.toISOString());

    const after = await guard();
    expect(after.passed).toBe(true);
    expect(after.snapshot).toMatchObject({
      swmsId: "swms_1",
      swmsSignedAt: world.db.state.row?.signedAt,
    });
  });
});

describe("reading the SWMS writes nothing (acceptance 4)", () => {
  it("GET on a job with no SWMS saves no row", async () => {
    expect((await read()).status).toBe(200);
    expect(world.db.state.row).toBeNull();
    expect(world.db.state.writes).toBe(0);
    expect(world.tenancyCalls).not.toContain("scoped-write");
  });

  it("a signed text is the same after it is opened again, even when the hazards changed", async () => {
    const draftView = await view(await save());
    await sign({ revision: draftView.revision });
    const before = { ...world.db.state.row };
    const writes = world.db.state.writes;

    world.gasIsolated = false;
    const reopened = await view(await read());
    await read();

    expect(world.db.state.row).toEqual(before);
    expect(world.db.state.writes).toBe(writes);
    expect(reopened).toMatchObject({ outOfDate: true, revision: draftView.revision });
    expect(reopened.signedAt).not.toBeNull();
  });
});

describe("one signature only (acceptance 3)", () => {
  it("signing twice keeps the first signature", async () => {
    const draftView = await view(await save());
    await sign({ revision: draftView.revision });
    const first = { ...world.db.state.row };

    world.sessionUserId = "tech_1";
    const again = await sign({ revision: draftView.revision });
    expect(again.status).toBe(200);
    expect(((await again.json()) as { outcome: string }).outcome).toBe("already_signed");
    expect(world.db.state.row).toEqual(first);
  });

  it("two requests signing at once leave one signature", async () => {
    const draftView = await view(await save());
    const writes = world.db.state.writes;
    const [a, b] = await Promise.all([
      sign({ revision: draftView.revision }),
      sign({ revision: draftView.revision }),
    ]);
    const outcomes = [
      ((await a.json()) as { outcome: string }).outcome,
      ((await b.json()) as { outcome: string }).outcome,
    ].sort();
    expect(outcomes).toEqual(["already_signed", "signed"]);
    expect(world.db.state.writes - writes).toBe(1);
  });
});

describe("a signed SWMS is not edited in place", () => {
  it("refuses to regenerate it, and a new revision clears the signature", async () => {
    const draftView = await view(await save());
    await sign({ revision: draftView.revision });
    const signedRow = { ...world.db.state.row };
    world.gasIsolated = false;

    const refused = await save();
    expect(refused.status).toBe(409);
    expect(await errorCode(refused)).toBe("SIGNED_ROW_REFUSED");
    expect(world.db.state.row).toEqual(signedRow);

    const wrong = await save({ replaceSignedRevision: swmsRevision("other text") });
    expect(wrong.status).toBe(409);
    expect(world.db.state.row).toEqual(signedRow);

    const replaced = await save({ replaceSignedRevision: draftView.revision });
    expect(replaced.status).toBe(200);
    const next = await view(replaced);
    expect(next).toMatchObject({ signedAt: null, signedByName: null, outOfDate: false });
    expect(next.revision).not.toBe(draftView.revision);
    expect(next.draft?.hazards.map((h) => h.category)).toEqual(["slip", "gas"]);
    expect(world.db.state.audit).toHaveLength(1);
    expect(world.db.state.audit[0]).toMatchObject({ userId: "owner_1", entityId: "swms_1" });

    // The old signature no longer counts: the step is refused until re-signed.
    expect((await guard()).passed).toBe(false);
  });

  it("rejects a replaceSignedRevision that is not text", async () => {
    await save();
    const bad = await save({ replaceSignedRevision: 7 });
    expect(bad.status).toBe(400);
    expect(await errorCode(bad)).toBe("VALIDATION");
  });

  it("rejects a body that is not JSON", async () => {
    const bad = await POST(
      new NextRequest(URL_BASE, { method: "POST", body: "{nope" }),
      ctx,
    );
    expect(bad.status).toBe(400);
    expect(world.db.state.row).toBeNull();
  });
});

describe("signing is refused when it should be", () => {
  it("no SWMS yet: 404, nothing written", async () => {
    const response = await sign({ revision: swmsRevision("x") });
    expect(response.status).toBe(404);
    expect(world.db.state.row).toBeNull();
  });

  it("no revision: 400", async () => {
    await save();
    for (const body of [undefined, {}, { revision: "" }, { revision: 5 }]) {
      const response = await sign(body);
      expect(response.status).toBe(400);
    }
    expect(world.db.state.row?.signedAt).toBeNull();
  });

  it("a revision other than the saved text: 409, not signed", async () => {
    await save();
    const response = await sign({ revision: swmsRevision("old text") });
    expect(response.status).toBe(409);
    expect(await errorCode(response)).toBe("CONFLICT");
    expect(world.db.state.row?.signedAt).toBeNull();
  });

  it("hazards changed since the SWMS was made: 409 until it is updated", async () => {
    const draftView = await view(await save());
    world.gasIsolated = false;
    const response = await sign({ revision: draftView.revision });
    expect(response.status).toBe(409);
    expect(world.db.state.row?.signedAt).toBeNull();

    const updated = await view(await save());
    expect((await sign({ revision: updated.revision })).status).toBe(200);
    expect(world.db.state.row?.signedAt).not.toBeNull();
  });
});

describe("who can open and who can sign (acceptance 5)", () => {
  it("GET asks for the read reach only", async () => {
    await read();
    expect(world.tenancyCalls[0]).toBe("read");
  });

  it("POST and sign ask for the assigned-write reach and write inside the scope", async () => {
    const draftView = await view(await save());
    expect(world.tenancyCalls.slice(0, 2)).toEqual(["assigned-write", "scoped-write"]);
    world.tenancyCalls = [];
    await sign({ revision: draftView.revision });
    expect(world.tenancyCalls.slice(0, 2)).toEqual(["assigned-write", "scoped-write"]);
    expect(world.tenancyCalls).not.toContain("read");
  });

  it("a user from another business gets 404 everywhere and nothing is written", async () => {
    world.readable = false;
    world.writable = false;
    expect((await read()).status).toBe(404);
    expect((await save()).status).toBe(404);
    expect((await sign({ revision: swmsRevision("x") })).status).toBe(404);
    expect(world.db.state.writes).toBe(0);
  });

  it("the assigned technician creates and signs a colleague's job", async () => {
    world.sessionUserId = "tech_1";
    world.viaAssignment = true;
    const draftView = await view(await save());
    expect(draftView).toMatchObject({ canEdit: true, canSign: true });
    const signed = await view(await sign({ revision: draftView.revision }));
    expect(signed.signedByName).toBe("Terry Tech");
    expect(world.db.state.row?.signedByUserId).toBe("tech_1");
  });

  it("a manager with the write reach signs", async () => {
    const draftView = await view(await save());
    world.sessionUserId = "manager_1";
    expect((await sign({ revision: draftView.revision })).status).toBe(200);
    expect(world.db.state.row?.signedByUserId).toBe("manager_1");
  });

  it("a colleague with only the read reach can open it and cannot change or sign it", async () => {
    const draftView = await view(await save());
    world.sessionUserId = "manager_1";
    world.writable = false;
    const seen = await view(await read());
    expect(seen).toMatchObject({ exists: true, canEdit: false, canSign: false });
    expect((await save()).status).toBe(404);
    expect((await sign({ revision: draftView.revision })).status).toBe(404);
    expect(world.db.state.row?.signedAt).toBeNull();
  });

  it("a junior technician can create the SWMS and cannot sign it", async () => {
    world.sessionUserId = "junior_1";
    world.viaAssignment = true;
    const draftView = await view(await save());
    expect(draftView).toMatchObject({ canEdit: true, canSign: false });
    const response = await sign({ revision: draftView.revision });
    expect(response.status).toBe(403);
    expect(await errorCode(response)).toBe("FORBIDDEN");
    expect(world.db.state.row?.signedAt).toBeNull();
  });

  it("a user row that no longer exists cannot sign", async () => {
    const draftView = await view(await save());
    world.sessionUserId = "ghost_1";
    expect((await sign({ revision: draftView.revision })).status).toBe(403);
    expect(world.db.state.row?.signedAt).toBeNull();
  });

  it("a reach lost between the check and the write changes nothing", async () => {
    world.scopeHolds = false;
    expect((await save()).status).toBe(404);
    expect(world.db.state.row).toBeNull();
    world.scopeHolds = true;
    const draftView = await view(await save());
    world.scopeHolds = false;
    expect((await sign({ revision: draftView.revision })).status).toBe(404);
    expect(world.db.state.row?.signedAt).toBeNull();
  });

  it("no session: 401 on all three", async () => {
    world.sessionUserId = null;
    expect((await read()).status).toBe(401);
    expect((await save()).status).toBe(401);
    expect((await sign({ revision: "x" })).status).toBe(401);
    expect(world.tenancyCalls).toEqual([]);
  });
});

describe("an older SWMS row that is not in the generator's shape", () => {
  it("is shown as unreadable and out of date, and cannot be signed until updated", async () => {
    world.db.state.row = {
      id: "swms_1",
      inspectionId: "insp_1",
      contentJson: JSON.stringify({ title: "V1 reference SWMS", hazards: [{ type: "electrical" }] }),
      signedAt: null,
      signedByUserId: null,
      updatedAt: new Date(),
    };
    const seen = await view(await read());
    expect(seen).toMatchObject({ exists: true, unreadable: true, draft: null, outOfDate: true });
    expect((await sign({ revision: seen.revision })).status).toBe(409);

    const updated = await view(await save());
    expect(updated).toMatchObject({ unreadable: false, outOfDate: false });
  });
});

describe("a write decides on what is true once it holds the job", () => {
  it("hazards that change before the signature is written refuse the signing", async () => {
    const draftView = await view(await save());
    world.beforeWork = () => {
      world.gasIsolated = false;
    };
    const response = await sign({ revision: draftView.revision });
    expect(response.status).toBe(409);
    expect(world.db.state.row?.signedAt).toBeNull();
  });

  it("hazards that change before the save is written are in the saved text", async () => {
    world.beforeWork = () => {
      world.gasIsolated = false;
    };
    const saved = await view(await save());
    expect(saved.draft?.hazards.map((h) => h.category)).toEqual(["slip", "gas"]);
  });

  it("a signing role removed before the signature is written refuses the signing", async () => {
    world.sessionUserId = "tech_1";
    world.viaAssignment = true;
    const draftView = await view(await save());
    world.beforeWork = () => {
      world.users.tech_1.isJuniorTechnician = true;
    };
    const response = await sign({ revision: draftView.revision });
    expect(response.status).toBe(403);
    expect(await errorCode(response)).toBe("FORBIDDEN");
    expect(world.db.state.row?.signedAt).toBeNull();
  });

  it("the role and the hazards are read inside the write, with the signer's row locked", async () => {
    const draftView = await view(await save());
    expect(world.txReads).toEqual(["inspection"]);
    world.txReads = [];
    await sign({ revision: draftView.revision });
    expect(world.txReads).toEqual(["user", "inspection"]);
    expect(world.locks).toEqual(["owner_1"]);
  });
});

describe("a request that writes no SWMS leaves the job untouched", () => {
  it("refused and repeated saves", async () => {
    const draftView = await view(await save());
    expect(world.parentBumps).toBe(1);
    expect((await save()).status).toBe(200);
    expect(world.parentBumps).toBe(1);
    await sign({ revision: draftView.revision });
    expect(world.parentBumps).toBe(2);
    world.gasIsolated = false;
    expect((await save()).status).toBe(409);
    expect((await save({ replaceSignedRevision: swmsRevision("other") })).status).toBe(409);
    expect(world.parentBumps).toBe(2);
  });

  it("refused and repeated signings", async () => {
    expect((await sign({ revision: swmsRevision("x") })).status).toBe(404);
    expect(world.parentBumps).toBe(0);
    const draftView = await view(await save());
    expect((await sign({ revision: swmsRevision("old") })).status).toBe(409);
    world.sessionUserId = "junior_1";
    expect((await sign({ revision: draftView.revision })).status).toBe(403);
    world.sessionUserId = "owner_1";
    world.gasIsolated = false;
    expect((await sign({ revision: draftView.revision })).status).toBe(409);
    world.gasIsolated = true;
    expect(world.parentBumps).toBe(1);
    await sign({ revision: draftView.revision });
    const again = await sign({ revision: draftView.revision });
    expect(again.status).toBe(200);
    expect(((await again.json()) as { outcome: string }).outcome).toBe("already_signed");
    expect(world.parentBumps).toBe(2);
  });
});

describe("a request body that is not an object is refused", () => {
  const raw = (url: string, body: string) =>
    new NextRequest(url, { method: "POST", body });

  it.each(["null", "[]", "1", '"text"'])("save with %s", async (body) => {
    const response = await POST(raw(URL_BASE, body), ctx);
    expect(response.status).toBe(400);
    expect(await errorCode(response)).toBe("VALIDATION");
    expect(world.db.state.row).toBeNull();
  });

  it.each(["null", "[]", "1", '"text"'])("sign with %s", async (body) => {
    await save();
    const response = await SIGN(raw(`${URL_BASE}/sign`, body), ctx);
    expect(response.status).toBe(400);
    expect(world.db.state.row?.signedAt).toBeNull();
  });
});

describe("the signed text is kept when a new revision replaces it", () => {
  it("the audit row holds the exact text that was signed", async () => {
    const draftView = await view(await save());
    await sign({ revision: draftView.revision });
    const signedText = world.db.state.row?.contentJson;
    world.gasIsolated = false;
    await save({ replaceSignedRevision: draftView.revision });

    const kept = JSON.parse(String(world.db.state.audit[0].previousValue));
    expect(kept.contentJson).toBe(signedText);
    expect(swmsRevision(kept.contentJson)).toBe(kept.revision);
  });
});

describe("the signing time is written the business's way", () => {
  it("uses the job owner's business country and time zone", async () => {
    world.country = "NZ";
    world.timezone = "Pacific/Auckland";
    const draftView = await view(await save());
    const signedView = await view(await sign({ revision: draftView.revision }));
    expect(signedView.signedAtLabel).toBe(
      new Intl.DateTimeFormat("en-NZ", {
        dateStyle: "medium",
        timeStyle: "short",
        timeZone: "Pacific/Auckland",
      }).format(world.db.state.row?.signedAt as Date),
    );
  });
});
