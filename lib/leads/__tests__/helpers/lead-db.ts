/**
 * RA-8011 Slice B: a real Prisma client over real Postgres, in process.
 *
 * PGlite is Postgres compiled to WebAssembly; `pglite-socket` serves it on a
 * loopback port so the repo's own `pg` pool and Prisma driver adapter talk to
 * it exactly as they talk to production. That is what lets a test see the
 * database's own answers: a unique violation on the job link (P2002), a row
 * check refusing a bad write, the guarded `updateMany` count.
 *
 * Only the lead table comes from the real migration, read from disk unchanged.
 * Its parents are stubs with the real names and the columns the service reads.
 * The host is 127.0.0.1, so the repo's test database guard accepts it.
 *
 * PGlite is installed through the prisma devDependency. If it goes missing the
 * import fails and the suite fails; it never skips.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { PGlite } from "@electric-sql/pglite";
import { PGLiteSocketServer } from "@electric-sql/pglite-socket";
import { PrismaClient } from "@prisma/client";
import { PrismaPg } from "@prisma/adapter-pg";
import { Pool } from "pg";

const MIGRATION = "20261207120000_ra_8011_lead_pipeline";
const MIGRATION_SQL = join(
  __dirname,
  "..",
  "..",
  "..",
  "..",
  "prisma",
  "migrations",
  MIGRATION,
  "migration.sql",
);

const PARENTS = `
CREATE TABLE "User" (
  "id" text PRIMARY KEY,
  "role" text NOT NULL DEFAULT 'USER',
  "organizationId" text,
  "organizationLeftAt" timestamp(3),
  "organizationLeftId" text
);
CREATE TABLE "Client" (
  "id" text PRIMARY KEY,
  "userId" text NOT NULL REFERENCES "User"("id") ON DELETE CASCADE
);
CREATE TABLE "Inspection" (
  "id" text PRIMARY KEY,
  "clientId" text REFERENCES "Client"("id") ON DELETE CASCADE,
  "userId" text NOT NULL REFERENCES "User"("id") ON DELETE CASCADE
);
`;

export type LeadDb = {
  prisma: PrismaClient;
  /** Raw SQL against the same database, for seeding and for reading back. */
  sql: PGlite;
  /** Empties every table and reseeds the fixture. */
  reset: () => Promise<void>;
  stop: () => Promise<void>;
};

/** Two businesses: A has an owner, a manager and a technician; B has an owner. */
const FIXTURE = `
INSERT INTO "User" VALUES ('admin-a'), ('manager-a'), ('tech-a'), ('admin-b'), ('operator');
INSERT INTO "Client" VALUES
  ('c-a', 'admin-a'), ('c-m', 'manager-a'), ('c-t', 'tech-a'), ('c-b', 'admin-b');
INSERT INTO "Inspection" VALUES
  ('j-a', 'c-a', 'admin-a'), ('j-a2', 'c-a', 'admin-a'),
  ('j-m', 'c-m', 'manager-a'), ('j-b', 'c-b', 'admin-b');
`;

export async function startLeadDb(): Promise<LeadDb> {
  const sql = new PGlite();
  await sql.exec(PARENTS);
  await sql.exec(readFileSync(MIGRATION_SQL, "utf8"));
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

  return {
    prisma,
    sql,
    reset: async () => {
      await sql.exec(
        `TRUNCATE "Lead", "Inspection", "Client", "User" RESTART IDENTITY CASCADE;`,
      );
      await sql.exec(FIXTURE);
    },
    stop: async () => {
      await prisma.$disconnect();
      await pool.end().catch(() => undefined);
      await server.stop();
      await sql.close();
    },
  };
}
