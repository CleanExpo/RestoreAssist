/**
 * RA-8011 Slice A: the lead migration and its down.sql, run against real
 * Postgres (PGlite, in process, no network, no shared database).
 *
 * The SQL under test is read from disk unchanged:
 *   prisma/migrations/20261207120000_ra_8011_lead_pipeline/migration.sql
 *   prisma/migrations/20261207120000_ra_8011_lead_pipeline/down.sql
 *
 * The parent tables are minimal stubs with the real names and the real
 * Client.userId -> User cascade, so deleting a client, a client's owner, or a
 * lead's creator runs the same foreign-key chain production runs.
 *
 * Watching it fail (each must turn this suite red):
 *   RA_8011_SCHEMA_RED=restrict  the client foreign key as ON DELETE RESTRICT
 *   RA_8011_SCHEMA_RED=keep-type down.sql without its DROP TYPE "LeadStage"
 *
 * PGlite is installed through the prisma devDependency. If it goes missing the
 * import fails and this suite fails; it never skips.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { PGlite } from "@electric-sql/pglite";
import { afterAll, beforeEach, describe, expect, it } from "vitest";

const MIGRATION = "20261207120000_ra_8011_lead_pipeline";
const DIR = join(__dirname, "..", "..", "..", "prisma", "migrations", MIGRATION);
const RED = process.env.RA_8011_SCHEMA_RED ?? "";

let FORWARD = readFileSync(join(DIR, "migration.sql"), "utf8");
let DOWN = readFileSync(join(DIR, "down.sql"), "utf8");

if (RED === "restrict") {
  const cascade =
    'REFERENCES "Client"("id") ON DELETE CASCADE ON UPDATE CASCADE';
  if (!FORWARD.includes(cascade)) throw new Error("red control found nothing to plant");
  FORWARD = FORWARD.replace(cascade, 'REFERENCES "Client"("id") ON DELETE RESTRICT ON UPDATE CASCADE');
}
if (RED === "keep-type") {
  const drop = 'DROP TYPE IF EXISTS "LeadStage";';
  if (!DOWN.includes(drop)) throw new Error("red control found nothing to plant");
  DOWN = DOWN.replace(drop, "");
}

const PARENTS = `
CREATE TABLE "User" ("id" text PRIMARY KEY);
CREATE TABLE "Client" (
  "id" text PRIMARY KEY,
  "userId" text NOT NULL REFERENCES "User"("id") ON DELETE CASCADE
);
CREATE TABLE "Inspection" ("id" text PRIMARY KEY);
CREATE TABLE "_prisma_migrations" (
  "id" text PRIMARY KEY,
  "migration_name" text NOT NULL
);
INSERT INTO "_prisma_migrations" VALUES ('earlier', '20261123130000_ra_8501_contents_item_room');
`;

const FIXTURE = `
INSERT INTO "User" VALUES ('owner'), ('staff'), ('other-owner');
INSERT INTO "Client" VALUES ('client-1', 'owner'), ('client-2', 'other-owner');
INSERT INTO "Inspection" VALUES ('job-1');
`;

let db: PGlite;

async function lead(
  id: string,
  fields: Record<string, string | null> = {},
): Promise<void> {
  const row: Record<string, string | null> = {
    id,
    clientId: "client-1",
    createdByUserId: "staff",
    source: "PHONE",
    summary: "Burst pipe in the kitchen",
    updatedAt: "2026-12-07T00:00:00Z",
    ...fields,
  };
  const cols = Object.keys(row);
  await db.query(
    `INSERT INTO "Lead" (${cols.map((c) => `"${c}"`).join(", ")}) VALUES (${cols
      .map((_, i) => `$${i + 1}`)
      .join(", ")})`,
    Object.values(row),
  );
}

async function leadRow(id: string) {
  const { rows } = await db.query<Record<string, unknown>>(
    `SELECT * FROM "Lead" WHERE "id" = $1`,
    [id],
  );
  return rows[0] ?? null;
}

beforeEach(async () => {
  if (db) await db.close();
  db = new PGlite();
  await db.exec(PARENTS);
  await db.exec(FORWARD);
  await db.exec(FIXTURE);
});

afterAll(async () => {
  await db?.close();
});

describe("RA-8011 lead migration: deletes keep working with a lead present", () => {
  it("(a) deleting a client deletes its leads instead of failing", async () => {
    await lead("lead-1");
    await db.query(`DELETE FROM "Client" WHERE "id" = 'client-1'`);
    expect(await leadRow("lead-1")).toBeNull();
  });

  it("(b) deleting the client's owner succeeds when someone else created the lead", async () => {
    await lead("lead-1", { createdByUserId: "staff" });
    await db.query(`DELETE FROM "User" WHERE "id" = 'owner'`);
    expect(await leadRow("lead-1")).toBeNull();
    const { rows } = await db.query(`SELECT 1 FROM "User" WHERE "id" = 'staff'`);
    expect(rows).toHaveLength(1);
  });

  it("(c) deleting a user who owns the client and created the lead succeeds", async () => {
    await lead("lead-1", { createdByUserId: "owner" });
    await db.query(`DELETE FROM "User" WHERE "id" = 'owner'`);
    expect(await leadRow("lead-1")).toBeNull();
  });

  it("(d) deleting the lead's creator keeps the lead with no creator", async () => {
    await lead("lead-1", { createdByUserId: "staff" });
    await db.query(`DELETE FROM "User" WHERE "id" = 'staff'`);
    expect(await leadRow("lead-1")).toMatchObject({
      id: "lead-1",
      clientId: "client-1",
      createdByUserId: null,
    });
  });

  it("deleting the won job keeps the won lead with no job", async () => {
    await lead("lead-1", { stage: "WON", inspectionId: "job-1" });
    await db.query(`DELETE FROM "Inspection" WHERE "id" = 'job-1'`);
    expect(await leadRow("lead-1")).toMatchObject({ stage: "WON", inspectionId: null });
  });

  it("a deleted client's leads do not touch another business's leads", async () => {
    await lead("lead-1");
    await lead("lead-2", { clientId: "client-2", createdByUserId: "other-owner" });
    await db.query(`DELETE FROM "Client" WHERE "id" = 'client-1'`);
    expect(await leadRow("lead-2")).not.toBeNull();
  });
});

describe("RA-8011 lead migration: row checks", () => {
  it("defaults a new lead to NEW with a stage-change time", async () => {
    await lead("lead-1");
    const row = await leadRow("lead-1");
    expect(row).toMatchObject({ stage: "NEW", lostReason: null, inspectionId: null });
    expect(row?.stageChangedAt).toBeInstanceOf(Date);
  });

  it.each([
    ["a job on a lead that is not WON", { stage: "QUOTED", inspectionId: "job-1" }, "Lead_won_job_check"],
    ["LOST with no reason", { stage: "LOST" }, "Lead_lost_reason_check"],
    ["a reason on a lead that is not LOST", { stage: "CONTACTED", lostReason: "Went elsewhere" }, "Lead_lost_reason_check"],
    ["an empty summary", { summary: "" }, "Lead_summary_check"],
    ["a summary over 500 characters", { summary: "x".repeat(501) }, "Lead_summary_check"],
    ["notes over 5000 characters", { notes: "x".repeat(5001) }, "Lead_notes_check"],
    ["an empty lost reason", { stage: "LOST", lostReason: "" }, "Lead_lostReason_check"],
    ["a stage that does not exist", { stage: "MAYBE" }, "invalid input value for enum"],
  ] as const)("refuses %s", async (_name, fields, message) => {
    await expect(lead("lead-bad", fields)).rejects.toThrow(message);
  });

  it("refuses a second lead won into the same job", async () => {
    await lead("lead-1", { stage: "WON", inspectionId: "job-1" });
    await expect(lead("lead-2", { stage: "WON", inspectionId: "job-1" })).rejects.toThrow(
      "Lead_inspectionId_key",
    );
  });

  it("accepts the boundary values", async () => {
    await lead("lead-1", { summary: "x".repeat(500), notes: "x".repeat(5000) });
    await lead("lead-2", { stage: "LOST", lostReason: "x".repeat(500) });
    await lead("lead-3", { stage: "WON", inspectionId: null });
    expect(await leadRow("lead-3")).toMatchObject({ stage: "WON" });
  });

  it("turns row-level security on for the table", async () => {
    const { rows } = await db.query<{ relrowsecurity: boolean }>(
      `SELECT relrowsecurity FROM pg_class WHERE relname = 'Lead'`,
    );
    expect(rows).toEqual([{ relrowsecurity: true }]);
  });
});

describe("RA-8011 lead migration: down.sql", () => {
  async function leadObjects() {
    const { rows } = await db.query<{ name: string }>(`
      SELECT relname AS name FROM pg_class WHERE relname LIKE 'Lead%'
      UNION ALL
      SELECT typname FROM pg_type WHERE typname IN ('LeadStage', 'LeadSource')
      ORDER BY 1`);
    return rows.map((r) => r.name);
  }

  async function ledger() {
    const { rows } = await db.query<{ migration_name: string }>(
      `SELECT "migration_name" FROM "_prisma_migrations" ORDER BY 1`,
    );
    return rows.map((r) => r.migration_name);
  }

  it("positive control: the forward migration created the objects it names", async () => {
    expect(await leadObjects()).toEqual(
      expect.arrayContaining(["Lead", "LeadSource", "LeadStage", "Lead_pkey", "Lead_inspectionId_key"]),
    );
  });

  it("leaves no lead object, removes its own ledger row and keeps the others", async () => {
    await db.query(
      `INSERT INTO "_prisma_migrations" VALUES ('this', '${MIGRATION}')`,
    );
    await lead("lead-1");
    await db.exec(DOWN);
    expect(await leadObjects()).toEqual([]);
    expect(await ledger()).toEqual(["20261123130000_ra_8501_contents_item_room"]);
    const { rows } = await db.query(`SELECT 1 FROM "Client"`);
    expect(rows).toHaveLength(2);
  });

  it("can be run twice", async () => {
    await db.exec(DOWN);
    await db.exec(DOWN);
    expect(await leadObjects()).toEqual([]);
  });

  it("lets the forward migration apply cleanly again afterwards", async () => {
    await db.exec(DOWN);
    await db.exec(FORWARD);
    await lead("lead-1");
    expect(await leadRow("lead-1")).toMatchObject({ stage: "NEW" });
  });
});
