/**
 * RA-8011 Slice C1: a stage change writes exactly one LeadStageHistory row,
 * inside the same transaction as the lead, and nothing else writes one.
 *
 * Real Postgres (PGlite, helpers/lead-db.ts) with both lead migrations applied
 * from disk. Reach is replaced by the same small table lead-service.test.ts
 * uses; the platform flag is read through the REAL `isPlatformReach`.
 *
 * Fixture: business A has admin-a (owner), manager-a and tech-a, each with one
 * client (c-a, c-m, c-t). Business B has admin-b with c-b. "operator" is an
 * allowlisted support operator whose reach spans everyone.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { Prisma } from "@prisma/client";
import { startLeadDb, type LeadDb } from "./helpers/lead-db";

const holder = vi.hoisted(() => ({ prisma: null as unknown }));

vi.mock("@/lib/prisma", () => ({
  prisma: new Proxy(
    {},
    { get: (_t, prop) => (holder.prisma as Record<string | symbol, unknown>)[prop] },
  ),
}));

vi.mock("@/lib/idempotency", () => ({
  completeIdempotentSuccessInTransaction: vi.fn().mockResolvedValue(true),
}));

type Who = { read: string[] | null; write: string[] | null; platform?: boolean };
const ORG_A = ["admin-a", "manager-a", "tech-a"];
const WHO: Record<string, Who> = {
  "admin-a": { read: ORG_A, write: ORG_A },
  "manager-a": { read: ORG_A, write: ["manager-a"] },
  "tech-a": { read: ["tech-a"], write: ["tech-a"] },
  "admin-b": { read: ["admin-b"], write: ["admin-b"] },
  operator: { read: null, write: null, platform: true },
};

function ownersWhere(owners: string[] | null): Prisma.ClientWhereInput {
  return owners === null ? {} : { userId: { in: owners } };
}

vi.mock("@/lib/auth/assert-tenancy", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/auth/assert-tenancy")>();
  const reach = (kind: "read" | "write") => async (session: { user?: { id?: string | null } | null } | null) => {
    const who = session?.user?.id ? WHO[session.user.id] : undefined;
    if (!who) return { ok: false as const, status: 401 as const, reason: "Unauthorized" };
    return {
      ok: true as const,
      data: { client: ownersWhere(who[kind]) },
      platform: who.platform === true,
    };
  };
  return {
    ...actual,
    resolveLeadReach: reach("read"),
    resolveLeadWriteReach: reach("write"),
    resolveInspectionReach: async (session: { user?: { id?: string | null } | null } | null) => {
      const who = session?.user?.id ? WHO[session.user.id] : undefined;
      if (!who) return { ok: false as const, status: 401 as const, reason: "Unauthorized" };
      return {
        ok: true as const,
        data: who.read === null ? {} : { userId: { in: who.read } },
      };
    },
  };
});

import { deleteLead, updateLead } from "../lead-service";

const as = (id: string) => ({ user: { id } });
const T0 = new Date("2026-12-07T01:00:00.000Z");

let db: LeadDb;
let info: ReturnType<typeof vi.spyOn>;

beforeAll(async () => {
  db = await startLeadDb();
  holder.prisma = db.prisma;
});
afterAll(async () => {
  await db?.stop();
});
beforeEach(async () => {
  await db.reset();
  info = vi.spyOn(console, "info").mockImplementation(() => undefined);
  vi.spyOn(console, "warn").mockImplementation(() => undefined);
  vi.spyOn(console, "error").mockImplementation(() => undefined);
});
afterEach(() => {
  vi.restoreAllMocks();
});

async function seed(id: string, fields: Record<string, string | null> = {}): Promise<void> {
  const row: Record<string, string | null> = {
    id,
    clientId: "c-a",
    createdByUserId: "admin-a",
    source: "PHONE",
    summary: "Burst pipe in the kitchen",
    createdAt: T0.toISOString(),
    updatedAt: T0.toISOString(),
    stageChangedAt: T0.toISOString(),
    ...fields,
  };
  const cols = Object.keys(row);
  await db.sql.query(
    `INSERT INTO "Lead" (${cols.map((c) => `"${c}"`).join(", ")}) VALUES (${cols
      .map((_, i) => `$${i + 1}`)
      .join(", ")})`,
    Object.values(row),
  );
}

const stored = (id: string) => db.prisma.lead.findUnique({ where: { id } });
const etagOf = async (id: string) => (await stored(id))!.updatedAt;

/** History rows for a lead, oldest first, read straight from the table. */
async function history(leadId: string) {
  return db.prisma.leadStageHistory.findMany({
    where: { leadId },
    orderBy: [{ changedAt: "asc" }, { id: "asc" }],
  });
}

async function allHistoryCount(): Promise<number> {
  const { rows } = await db.sql.query<{ n: number }>(
    `SELECT count(*)::int AS n FROM "LeadStageHistory"`,
  );
  return rows[0].n;
}

async function move(actor: string, id: string, patch: Record<string, unknown>) {
  return updateLead(as(actor), id, patch as never, await etagOf(id));
}

describe("RA-8011 C1: one history row per real stage change", () => {
  it("records who moved it, from where, to where and when, for a lead someone else created", async () => {
    await seed("l-m", { clientId: "c-m", createdByUserId: "manager-a" });
    const out = await move("admin-a", "l-m", { stage: "CONTACTED" });
    expect(out.ok).toBe(true);

    const rows = await history("l-m");
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      leadId: "l-m",
      fromStage: "NEW",
      toStage: "CONTACTED",
      changedByUserId: "admin-a",
      viaPlatformOperator: false,
    });
    const lead = await stored("l-m");
    expect(rows[0].changedAt.getTime()).toBe(lead!.stageChangedAt.getTime());
    expect(rows[0].changedAt.getTime()).toBe(lead!.updatedAt.getTime());
  });

  it("consecutive moves form a chain: each row starts where the last one ended", async () => {
    await seed("l-a");
    expect((await move("admin-a", "l-a", { stage: "CONTACTED" })).ok).toBe(true);
    expect((await move("admin-a", "l-a", { stage: "QUOTED" })).ok).toBe(true);
    expect((await move("admin-a", "l-a", { stage: "INSPECTION_BOOKED" })).ok).toBe(true);
    const rows = await history("l-a");
    expect(rows.map((r) => [r.fromStage, r.toStage])).toEqual([
      ["NEW", "CONTACTED"],
      ["CONTACTED", "QUOTED"],
      ["QUOTED", "INSPECTION_BOOKED"],
    ]);
    for (let i = 0; i + 1 < rows.length; i++) {
      expect(rows[i].toStage).toBe(rows[i + 1].fromStage);
    }
  });

  it("a move to LOST writes the retention clock: its changedAt equals the lead's stageChangedAt", async () => {
    await seed("l-a", { stage: "QUOTED" });
    expect(
      (await move("admin-a", "l-a", { stage: "LOST", lostReason: "Chose another provider" })).ok,
    ).toBe(true);
    const rows = await history("l-a");
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ fromStage: "QUOTED", toStage: "LOST" });
    expect(rows[0].changedAt.getTime()).toBe((await stored("l-a"))!.stageChangedAt.getTime());
  });

  it("a support operator's move is marked, so the tenant never sees the operator's name", async () => {
    await seed("l-a");
    expect((await move("operator", "l-a", { stage: "CONTACTED" })).ok).toBe(true);
    expect((await history("l-a"))[0]).toMatchObject({
      changedByUserId: "operator",
      viaPlatformOperator: true,
    });
  });

  it("logs the change line with the same time the row records", async () => {
    await seed("l-a");
    expect((await move("admin-a", "l-a", { stage: "CONTACTED" })).ok).toBe(true);
    const line = info.mock.calls.find(([tag]) => tag === "[lead.changed]");
    expect(line).toBeDefined();
    const at = (line![1] as { at: string }).at;
    expect(at).toBe((await history("l-a"))[0].changedAt.toISOString());
  });
});

describe("RA-8011 C1: no row when nothing changed stage", () => {
  it("a patch naming the current stage writes no row, and the lead's updatedAt still advances", async () => {
    await seed("l-a", { stage: "CONTACTED" });
    const before = await etagOf("l-a");
    expect((await move("admin-a", "l-a", { stage: "CONTACTED" })).ok).toBe(true);
    expect(await allHistoryCount()).toBe(0);
    expect((await etagOf("l-a")).getTime()).toBeGreaterThan(before.getTime());
  });

  it("an edit that does not name a stage writes no row", async () => {
    await seed("l-a");
    expect((await move("admin-a", "l-a", { summary: "Now two rooms" })).ok).toBe(true);
    expect(await allHistoryCount()).toBe(0);
  });

  it("a WON retry after a lost reply returns the lead and writes no second row", async () => {
    await seed("l-m", { clientId: "c-m", createdByUserId: "manager-a" });
    const staleTag = await etagOf("l-m");
    const first = await updateLead(as("admin-a"), "l-m", { stage: "WON", inspectionId: "j-m" } as never, staleTag);
    expect(first.ok).toBe(true);
    const retry = await updateLead(as("admin-a"), "l-m", { stage: "WON", inspectionId: "j-m" } as never, staleTag);
    expect(retry.ok).toBe(true);
    expect(await history("l-m")).toHaveLength(1);
  });

  it("a stale If-Match on a stage change is 409 and writes nothing at all", async () => {
    await seed("l-a");
    const stale = await etagOf("l-a");
    expect((await move("admin-a", "l-a", { summary: "Someone else edited" })).ok).toBe(true);
    const out = await updateLead(as("admin-a"), "l-a", { stage: "QUOTED" } as never, stale);
    expect(out).toMatchObject({ ok: false, status: 409, stage: "cas-stale" });
    expect(await allHistoryCount()).toBe(0);
    expect((await stored("l-a"))!.stage).toBe("NEW");
  });

  it("a caller who may read but not write the lead is refused and no row is written", async () => {
    await seed("l-a");
    const out = await move("manager-a", "l-a", { stage: "CONTACTED" });
    expect(out).toMatchObject({ ok: false, status: 403 });
    expect(await allHistoryCount()).toBe(0);
  });
});

describe("RA-8011 C1: the row and the lead commit or roll back together", () => {
  it("when the history insert fails, the lead's stage change rolls back too", async () => {
    await seed("l-a");
    const before = await stored("l-a");
    // NOT VALID checks only new rows: every insert for this lead is now refused.
    await db.sql.exec(
      `ALTER TABLE "LeadStageHistory" ADD CONSTRAINT "test_refuse_l_a" CHECK ("leadId" <> 'l-a') NOT VALID`,
    );
    try {
      const out = await move("admin-a", "l-a", { stage: "CONTACTED" });
      expect(out.ok).toBe(false);
      expect(out).toMatchObject({ status: 500 });
    } finally {
      await db.sql.exec(`ALTER TABLE "LeadStageHistory" DROP CONSTRAINT "test_refuse_l_a"`);
    }
    // Read back from the database, not from the service's answer.
    const after = await stored("l-a");
    expect(after!.stage).toBe("NEW");
    expect(after!.updatedAt.getTime()).toBe(before!.updatedAt.getTime());
    expect(after!.stageChangedAt.getTime()).toBe(before!.stageChangedAt.getTime());
    expect(await allHistoryCount()).toBe(0);
  });
});

describe("RA-8011 C1: history follows its lead and loses only the staff link", () => {
  it("deleting the lead deletes its history", async () => {
    await seed("l-a");
    expect((await move("admin-a", "l-a", { stage: "CONTACTED" })).ok).toBe(true);
    expect((await deleteLead(as("admin-a"), "l-a")).ok).toBe(true);
    expect(await allHistoryCount()).toBe(0);
  });

  it("deleting the client (a destruction request) deletes its leads' history", async () => {
    await seed("l-a");
    await seed("l-b", { clientId: "c-b", createdByUserId: "admin-b" });
    expect((await move("admin-a", "l-a", { stage: "CONTACTED" })).ok).toBe(true);
    expect((await move("admin-a", "l-a", { stage: "QUOTED" })).ok).toBe(true);
    expect((await move("admin-b", "l-b", { stage: "CONTACTED" })).ok).toBe(true);
    await db.sql.query(`DELETE FROM "Client" WHERE "id" = 'c-a'`);
    expect(await history("l-a")).toHaveLength(0);
    expect(await history("l-b")).toHaveLength(1);
  });

  it("deleting the staff account keeps the row and drops only who moved it", async () => {
    await seed("l-a");
    expect((await move("operator", "l-a", { stage: "CONTACTED" })).ok).toBe(true);
    await db.sql.query(`DELETE FROM "User" WHERE "id" = 'operator'`);
    expect(await history("l-a")).toEqual([
      expect.objectContaining({ fromStage: "NEW", toStage: "CONTACTED", changedByUserId: null }),
    ]);
  });

  it("the database refuses a row whose from and to stages are the same", async () => {
    await seed("l-a");
    await expect(
      db.sql.query(
        `INSERT INTO "LeadStageHistory" ("id", "leadId", "fromStage", "toStage") VALUES ('h-1', 'l-a', 'NEW', 'NEW')`,
      ),
    ).rejects.toThrow("LeadStageHistory_change_check");
  });
});
