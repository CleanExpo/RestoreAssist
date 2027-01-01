/**
 * The self-hosting migrations each add one table. down.sql must remove that
 * table and nothing else (same two layers as staff-training-register-rollback):
 *   1. Static, always runs: every object the forward migration adds belongs to
 *      the new table, and the new table is the only thing down.sql drops.
 *   2. On Postgres (DATABASE_URL, as `npm run test:db` and CI set it): the table
 *      refuses bad rows, row-level security is on, and, in one transaction that
 *      is rolled back, the table is present, down.sql runs twice, and it is gone.
 */
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { Client } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

const repoRoot = resolve(__dirname, "..", "..", "..");

const MIGRATIONS = [
  {
    folder: "20261217120000_self_hosted_copy",
    table: "SelfHostedCopy",
    goodRow: `('lic_1', 'abc123', true, now())`,
    badRows: [`('lic_2', '', true, now())`, `('lic_3', repeat('a', 65), true, now())`],
  },
];

const statements = (sql: string) =>
  sql
    .replace(/--[^\n]*/g, "")
    .split(";")
    .map((s) => s.trim())
    .filter(Boolean);

describe.each(MIGRATIONS)("$folder", ({ folder, table, goodRow, badRows }) => {
  const dir = join(repoRoot, "prisma", "migrations", folder);
  const forward = readFileSync(join(dir, "migration.sql"), "utf8");
  const down = readFileSync(join(dir, "down.sql"), "utf8");

  it("adds one table and touches nothing that existed before", () => {
    const created = [...forward.matchAll(/CREATE TABLE "([^"]+)"/g)].map((m) => m[1]);
    expect(created).toEqual([table]);
    for (const stmt of statements(forward)) {
      expect(stmt).toMatch(
        new RegExp(
          `^(CREATE TABLE "${table}" |ALTER TABLE "${table}" |CREATE (UNIQUE )?INDEX "[^"]+" ON "${table}")`,
        ),
      );
      expect(stmt).not.toMatch(/\bDROP\b|\bRENAME\b/i);
    }
    const listed = spawnSync(
      "python3",
      ["scripts/ci/sql_list_added_objects.py", join(dir, "migration.sql")],
      { cwd: repoRoot, encoding: "utf8" },
    );
    expect(listed.status, listed.stderr).toBe(0);
    for (const line of listed.stdout.trim().split("\n").filter(Boolean)) {
      expect(line.split("\t")[1], line).toBe(table);
    }
    expect(forward).toContain(`ALTER TABLE "${table}" ENABLE ROW LEVEL SECURITY;`);
  });

  it("down.sql drops that table and nothing else", () => {
    expect(statements(down)).toEqual([
      "SET lock_timeout = '5s'",
      `DROP TABLE IF EXISTS "${table}"`,
    ]);
  });

  describe.skipIf(!process.env.DATABASE_URL)("on Postgres", () => {
    const db = new Client({ connectionString: process.env.DATABASE_URL });
    beforeAll(() => db.connect());
    afterAll(() => db.end());

    const present = async () =>
      (await db.query("SELECT to_regclass(quote_ident($1)) IS NOT NULL AS ok", [table]))
        .rows[0].ok as boolean;

    it("has row-level security on", async () => {
      const r = await db.query("SELECT relrowsecurity FROM pg_class WHERE relname = $1", [table]);
      expect(r.rows).toEqual([{ relrowsecurity: true }]);
    });

    it("takes a good row and refuses bad ones", async () => {
      await db.query("BEGIN");
      try {
        await db.query(`INSERT INTO "${table}" VALUES ${goodRow}`);
        for (const row of badRows) {
          await db.query("SAVEPOINT bad");
          await expect(db.query(`INSERT INTO "${table}" VALUES ${row}`), row).rejects.toThrow(
            /violates check constraint/,
          );
          await db.query("ROLLBACK TO SAVEPOINT bad");
        }
      } finally {
        await db.query("ROLLBACK");
      }
    });

    it("is present, then gone after down.sql, which can run twice (rolled back)", async () => {
      await db.query("BEGIN");
      try {
        expect(await present()).toBe(true);
        await db.query(down);
        expect(await present()).toBe(false);
        await db.query(down);
      } finally {
        await db.query("ROLLBACK");
      }
      expect(await present()).toBe(true);
    });
  });
});
