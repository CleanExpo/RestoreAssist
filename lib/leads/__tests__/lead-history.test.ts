/**
 * RA-8011 Slice C: reading a lead's stage history, against real Postgres
 * (PGlite, both lead migrations). Rows are written by the real updateLead, so
 * the read is checked against what the writer actually stores.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { seedLead, startLeadDb, type LeadDb } from "./helpers/lead-db";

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

vi.mock("@/lib/auth/assert-tenancy", async (orig) =>
  (await import("./helpers/who-reach")).withWhoReach(await orig()),
);

import { LEAD_HISTORY_MAX, listLeadStageHistory } from "../lead-history";
import { updateLead } from "../lead-service";

const as = (id: string) => ({ user: { id } });

let db: LeadDb;
let warn: ReturnType<typeof vi.spyOn>;

beforeAll(async () => {
  db = await startLeadDb();
  holder.prisma = db.prisma;
});
afterAll(async () => {
  await db?.stop();
});
beforeEach(async () => {
  await db.reset();
  vi.spyOn(console, "info").mockImplementation(() => undefined);
  warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
  vi.spyOn(console, "error").mockImplementation(() => undefined);
});
afterEach(() => {
  vi.restoreAllMocks();
});

async function move(actor: string, id: string, stage: string) {
  const lead = await db.prisma.lead.findUnique({ where: { id } });
  const out = await updateLead(as(actor), id, { stage } as never, lead!.updatedAt);
  if (!out.ok) throw new Error(`move failed: ${out.status} ${out.stage}`);
}

async function history(actor: string, id: string) {
  const out = await listLeadStageHistory(as(actor), id);
  if (!out.ok) throw new Error(`history failed: ${out.status} ${out.stage}`);
  return out.data.history;
}

const operatorLines = () =>
  warn.mock.calls.filter(([tag]) => String(tag).startsWith("[tenancy.lead_operator"));

describe("RA-8011 history: what a business sees", () => {
  it("returns the moves newest first, with who made each by id and name", async () => {
    await seedLead(db, "l-a");
    await move("admin-a", "l-a", "CONTACTED");
    await move("admin-a", "l-a", "QUOTED");
    const rows = await history("manager-a", "l-a");
    expect(rows.map((r) => [r.fromStage, r.toStage])).toEqual([
      ["CONTACTED", "QUOTED"],
      ["NEW", "CONTACTED"],
    ]);
    expect(rows[0]).toMatchObject({
      changedBy: { id: "admin-a", name: "Ava Admin" },
      viaPlatformOperator: false,
    });
    expect(Number.isNaN(Date.parse(rows[0].changedAt))).toBe(false);
  });

  it("each row carries exactly stages, time and who, never lead text", async () => {
    await seedLead(db, "l-a");
    await move("admin-a", "l-a", "CONTACTED");
    const rows = await history("admin-a", "l-a");
    expect(Object.keys(rows[0]).sort()).toEqual([
      "changedAt",
      "changedBy",
      "fromStage",
      "toStage",
      "viaPlatformOperator",
    ]);
    expect(JSON.stringify(rows)).not.toContain("Burst pipe");
  });

  it("a support operator's move shows as support, never the operator's name", async () => {
    await seedLead(db, "l-a");
    await move("operator", "l-a", "CONTACTED");
    expect(await history("admin-a", "l-a")).toEqual([
      expect.objectContaining({ changedBy: null, viaPlatformOperator: true }),
    ]);
    expect(JSON.stringify(await history("admin-a", "l-a"))).not.toContain("Support Person");
  });

  it("a deleted staff account leaves the move with nobody named", async () => {
    // admin-a moves a lead on tech-a's client, so deleting admin-a's account
    // does not cascade the lead away with their own client.
    await seedLead(db, "l-t", { clientId: "c-t", createdByUserId: "tech-a" });
    await move("admin-a", "l-t", "CONTACTED");
    await db.sql.query(`DELETE FROM "User" WHERE "id" = 'admin-a'`);
    expect(await history("tech-a", "l-t")).toEqual([
      expect.objectContaining({
        fromStage: "NEW",
        toStage: "CONTACTED",
        changedBy: null,
        viaPlatformOperator: false,
      }),
    ]);
  });

  it(`returns at most ${LEAD_HISTORY_MAX} rows`, async () => {
    await seedLead(db, "l-a");
    const values = Array.from({ length: LEAD_HISTORY_MAX + 1 }, (_, i) => {
      const [from, to] = i % 2 === 0 ? ["NEW", "CONTACTED"] : ["CONTACTED", "NEW"];
      return `('h-${String(i).padStart(3, "0")}', 'l-a', '${from}', '${to}', '2026-12-07T01:00:00Z'::timestamp + interval '${i} seconds')`;
    });
    await db.sql.exec(
      `INSERT INTO "LeadStageHistory" ("id", "leadId", "fromStage", "toStage", "changedAt") VALUES ${values.join(", ")}`,
    );
    const rows = await history("admin-a", "l-a");
    expect(rows).toHaveLength(LEAD_HISTORY_MAX);
    expect(rows[0].changedAt).toBe("2026-12-07T01:01:40.000Z");
  });
});

describe("RA-8011 history: refusals", () => {
  it("another business's admin gets 404, the same as a missing lead, and no operator line", async () => {
    await seedLead(db, "l-a");
    await move("admin-a", "l-a", "CONTACTED");
    const theirs = await listLeadStageHistory(as("admin-b"), "l-a");
    const missing = await listLeadStageHistory(as("admin-b"), "l-nope");
    expect(theirs).toMatchObject({ ok: false, status: 404 });
    expect(missing).toMatchObject({ ok: false, status: 404 });
    expect((theirs as { message: string }).message).toBe((missing as { message: string }).message);
    expect(operatorLines()).toEqual([]);
  });

  it("a technician cannot read the history of a lead on a colleague's client", async () => {
    await seedLead(db, "l-a");
    expect(await listLeadStageHistory(as("tech-a"), "l-a")).toMatchObject({ ok: false, status: 404 });
  });

  it.each([
    ["a NUL byte", "l-a\u0000"],
    ["300 characters", "x".repeat(300)],
  ])("an id with %s is 404 without a database read", async (_name, id) => {
    const findFirst = vi.spyOn(db.prisma.lead, "findFirst");
    expect(await listLeadStageHistory(as("admin-a"), id)).toMatchObject({ ok: false, status: 404 });
    expect(findFirst).not.toHaveBeenCalled();
  });

  it("no session is 401", async () => {
    expect(await listLeadStageHistory(null, "l-a")).toMatchObject({ ok: false, status: 401 });
  });
});

describe("RA-8011 history: support operator reads", () => {
  it("an operator may read any lead's history, and the read is logged with the lead id", async () => {
    await seedLead(db, "l-b", { clientId: "c-b", createdByUserId: "admin-b" });
    await move("admin-b", "l-b", "CONTACTED");
    expect(await history("operator", "l-b")).toHaveLength(1);
    expect(operatorLines()).toEqual([
      ["[tenancy.lead_operator_read]", { userId: "operator", leadId: "l-b", action: "history" }],
    ]);
  });

  it("a tenant admin's read writes no operator line", async () => {
    await seedLead(db, "l-a");
    await history("admin-a", "l-a");
    expect(operatorLines()).toEqual([]);
  });
});
