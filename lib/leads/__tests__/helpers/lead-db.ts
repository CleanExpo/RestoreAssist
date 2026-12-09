/**
 * RA-8011 Slices B and C: a real Prisma client over real Postgres, in process.
 *
 * PGlite is Postgres compiled to WebAssembly; `pglite-socket` serves it on a
 * loopback port so the repo's own `pg` pool and Prisma driver adapter talk to
 * it exactly as they talk to production. That is what lets a test see the
 * database's own answers: a unique violation on the job link (P2002), a row
 * check refusing a bad write, the guarded `updateMany` count.
 *
 * The lead and stage-history tables come from the real migrations, read from
 * disk unchanged and applied in order. Their parents are stubs. Every stub
 * table and column is checked against the generated client's datamodel
 * (`Prisma.dmmf`) and every enum against the generated enum objects before the
 * stubs are created, so a stub cannot carry a name production does not have
 * (Slice C bench, E3). Foreign-key delete rules copy prisma/schema.prisma:
 * Client.userId CASCADE, Client.workspaceId SET NULL, Inspection.clientId
 * SET NULL, Inspection.userId CASCADE, WorkspaceMember CASCADE both ways.
 * The host is 127.0.0.1, so the repo's test database guard accepts it.
 *
 * PGlite is installed through the prisma devDependency. If it goes missing the
 * import fails and the suite fails; it never skips.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { PGlite } from "@electric-sql/pglite";
import { PGLiteSocketServer } from "@electric-sql/pglite-socket";
import {
  ClientStatus,
  InspectionStatus,
  Prisma,
  PrismaClient,
  WorkspaceMemberStatus,
} from "@prisma/client";
import { PrismaPg } from "@prisma/adapter-pg";
import { Pool } from "pg";

export const LEAD_MIGRATIONS = [
  "20261207120000_ra_8011_lead_pipeline",
  "20261208120000_ra_8011_lead_stage_history",
] as const;

export function migrationSql(name: string, file: "migration.sql" | "down.sql"): string {
  return readFileSync(
    join(__dirname, "..", "..", "..", "..", "prisma", "migrations", name, file),
    "utf8",
  );
}

/** The database name of a model's field, from the generated datamodel. Throws when absent. */
export function dbColumn(model: string, field: string): string {
  const m = Prisma.dmmf.datamodel.models.find((x) => x.name === model);
  if (!m) throw new Error(`stub names model ${model}, which the schema does not have`);
  const f = m.fields.find((x) => x.name === field);
  if (!f || f.kind === "object") {
    throw new Error(`stub names ${model}.${field}, which the schema does not have as a column`);
  }
  return f.dbName ?? f.name;
}

/** The database name of a model's table, from the generated datamodel. Throws when absent. */
export function dbTable(model: string): string {
  const m = Prisma.dmmf.datamodel.models.find((x) => x.name === model);
  if (!m) throw new Error(`stub names model ${model}, which the schema does not have`);
  return m.dbName ?? m.name;
}

const ENUMS: Record<string, Record<string, string>> = {
  ClientStatus,
  WorkspaceMemberStatus,
  InspectionStatus,
};

function enumType(name: string): string {
  const values = Object.values(ENUMS[name]);
  return `CREATE TYPE "${name}" AS ENUM (${values.map((v) => `'${v}'`).join(", ")});`;
}

type Col = [field: string, ddl: string];

/** CREATE TABLE for a stub, each column name taken from the datamodel. */
function stub(model: string, cols: Col[]): string {
  const body = cols.map(([field, ddl]) => `  "${dbColumn(model, field)}" ${ddl}`);
  return `CREATE TABLE "${dbTable(model)}" (\n${body.join(",\n")}\n);`;
}

// Column order matters: older tests insert into User, Client and Inspection
// positionally with (id), (id, userId) and (id, clientId, userId).
const PARENTS = [
  enumType("ClientStatus"),
  enumType("WorkspaceMemberStatus"),
  enumType("InspectionStatus"),
  stub("User", [
    ["id", "text PRIMARY KEY"],
    ["role", "text NOT NULL DEFAULT 'USER'"],
    ["organizationId", "text"],
    ["organizationLeftAt", "timestamp(3)"],
    ["organizationLeftId", "text"],
    ["name", "text"],
  ]),
  stub("Workspace", [["id", "text PRIMARY KEY"]]),
  stub("WorkspaceMember", [
    ["id", "text PRIMARY KEY"],
    ["workspaceId", `text NOT NULL REFERENCES "Workspace"("id") ON DELETE CASCADE`],
    ["userId", `text NOT NULL REFERENCES "User"("id") ON DELETE CASCADE`],
    ["status", `"WorkspaceMemberStatus" NOT NULL DEFAULT 'INVITED'`],
  ]),
  stub("Client", [
    ["id", "text PRIMARY KEY"],
    ["userId", `text NOT NULL REFERENCES "User"("id") ON DELETE CASCADE`],
    ["workspaceId", `text REFERENCES "Workspace"("id") ON DELETE SET NULL`],
    ["status", `"ClientStatus" NOT NULL DEFAULT 'ACTIVE'`],
    ["createdAt", "timestamp(3) NOT NULL DEFAULT CURRENT_TIMESTAMP"],
  ]),
  stub("Inspection", [
    ["id", "text PRIMARY KEY"],
    ["clientId", `text REFERENCES "Client"("id") ON DELETE SET NULL`],
    ["userId", `text NOT NULL REFERENCES "User"("id") ON DELETE CASCADE`],
    ["workspaceId", `text REFERENCES "Workspace"("id") ON DELETE SET NULL`],
    ["inspectionNumber", "text"],
    ["propertyAddress", "text"],
    ["status", `"InspectionStatus" NOT NULL DEFAULT 'DRAFT'`],
    ["createdAt", "timestamp(3) NOT NULL DEFAULT CURRENT_TIMESTAMP"],
  ]),
].join("\n");

export type LeadSql = {
  exec: (text: string) => Promise<void>;
  query: <R = Record<string, unknown>>(text: string, params?: unknown[]) => Promise<{ rows: R[] }>;
};

/** How long test SQL waits for the engine to leave a transaction before it fails. */
export const ENGINE_IDLE_WAIT_MS = 5000;

/** Test SQL that runs only once the engine is outside any transaction. */
export function engineSql(engine: PGlite, waitMs = ENGINE_IDLE_WAIT_MS): LeadSql {
  const idle = async () => {
    const until = Date.now() + waitMs;
    while (engine.isInTransaction()) {
      if (Date.now() > until) {
        throw new Error(
          `test database still inside a transaction after ${waitMs} ms; test SQL not run`,
        );
      }
      await new Promise((r) => setTimeout(r, 5));
    }
  };
  return {
    exec: async (text) => {
      await idle();
      await engine.exec(text);
    },
    query: async <R,>(text: string, params?: unknown[]) => {
      await idle();
      const out = await engine.query<R>(text, params);
      return { rows: out.rows };
    },
  };
}

export type LeadDb = {
  prisma: PrismaClient;
  /**
   * Raw SQL against the same database, for seeding and for reading back.
   *
   * It waits until the engine has left any transaction first. Under load the
   * socket bridge can tell Prisma a failed transaction's ROLLBACK is done before
   * the engine has run it, so SQL sent straight in landed inside the aborted
   * transaction ("current transaction is aborted") and failed every later test
   * in the file. The engine's own flag is the ground truth; the wait is bounded.
   */
  sql: LeadSql;
  /** Empties every table and reseeds the fixture. */
  reset: () => Promise<void>;
  stop: () => Promise<void>;
};

/**
 * Two businesses: A has an owner, a manager and a technician; B has an owner.
 * Workspace w-a holds business A; manager-a is an ACTIVE member and client c-a
 * belongs to it, so the workspace reach path has a real row to lock.
 * Jobs are dated on 2026-12-01 so a lead seeded at T0 (2026-12-07) is newer.
 */
const FIXTURE = `
INSERT INTO "User" ("id", "name") VALUES
  ('admin-a', 'Ava Admin'), ('manager-a', 'Max Manager'), ('tech-a', 'Tess Tech'),
  ('admin-b', 'Bo Admin'), ('operator', 'Support Person');
INSERT INTO "Workspace" VALUES ('w-a');
INSERT INTO "WorkspaceMember" ("id", "workspaceId", "userId", "status") VALUES
  ('wm-manager-a', 'w-a', 'manager-a', 'ACTIVE');
INSERT INTO "Client" ("id", "userId", "workspaceId") VALUES
  ('c-a', 'admin-a', 'w-a'), ('c-m', 'manager-a', NULL), ('c-t', 'tech-a', NULL), ('c-b', 'admin-b', NULL);
INSERT INTO "Inspection" ("id", "clientId", "userId", "inspectionNumber", "propertyAddress", "createdAt") VALUES
  ('j-a', 'c-a', 'admin-a', 'NIR-A1', '1 Example St', '2026-12-01T00:00:00Z'),
  ('j-a2', 'c-a', 'admin-a', 'NIR-A2', '2 Example St', '2026-12-01T00:00:00Z'),
  ('j-m', 'c-m', 'manager-a', 'NIR-M1', '3 Example St', '2026-12-01T00:00:00Z'),
  ('j-b', 'c-b', 'admin-b', 'NIR-B1', '4 Example St', '2026-12-01T00:00:00Z');
`;

export async function startLeadDb(): Promise<LeadDb> {
  const sql = new PGlite();
  await sql.exec(PARENTS);
  for (const name of LEAD_MIGRATIONS) {
    await sql.exec(migrationSql(name, "migration.sql"));
  }
  const server = new PGLiteSocketServer({ db: sql, port: 0, host: "127.0.0.1" });
  await server.start();
  const [host, port] = server.getServerConn().split(":");
  const pool = new Pool({
    host,
    port: Number(port),
    user: "postgres",
    database: "postgres",
    max: 1,
  });
  const prisma = new PrismaClient({ adapter: new PrismaPg(pool) });
  const tested = engineSql(sql);

  return {
    prisma,
    sql: tested,
    reset: async () => {
      await tested.exec(
        `TRUNCATE "LeadStageHistory", "Lead", "Inspection", "Client", "WorkspaceMember", "Workspace", "User" RESTART IDENTITY CASCADE;`,
      );
      await tested.exec(FIXTURE);
    },
    stop: async () => {
      await prisma.$disconnect();
      await pool.end().catch(() => undefined);
      await server.stop();
      await sql.close();
    },
  };
}

/**
 * Insert one lead row directly, for a test's starting state. Defaults: client
 * c-a, created by admin-a, stage NEW, all times 2026-12-07T01:00Z. Any column
 * can be overridden by its database name.
 */
export async function seedLead(
  db: LeadDb,
  id: string,
  fields: Record<string, string | null> = {},
): Promise<void> {
  const at = "2026-12-07T01:00:00.000Z";
  const row: Record<string, string | null> = {
    id,
    clientId: "c-a",
    createdByUserId: "admin-a",
    source: "PHONE",
    summary: "Burst pipe in the kitchen",
    createdAt: at,
    updatedAt: at,
    stageChangedAt: at,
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
