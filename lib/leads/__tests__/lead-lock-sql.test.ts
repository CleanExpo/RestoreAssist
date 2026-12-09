/**
 * RA-8011 Slice C1 (bench E3): every table and column the lead service names
 * in raw SQL exists in the Prisma schema under that database name.
 *
 * The lock statements are raw SQL, so a renamed column or an added `@map`
 * would not fail type-check; it would fail in production on the first write.
 * The PGlite stubs are built from the same schema names (helpers/lead-db.ts),
 * so this check is what ties the hand-written SQL to the schema.
 *
 * The checker reads lib/leads/lead-service.ts as text, takes every
 * `Prisma.sql`, `$queryRaw` and `$executeRaw` template, and resolves each
 * quoted identifier against Prisma.dmmf: a table after FROM or JOIN, an
 * `alias."column"` through that alias's table, and a bare `"column"` against
 * the statement's tables. A planted rename must be reported.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { Prisma } from "@prisma/client";

const SERVICE = join(__dirname, "..", "lead-service.ts");

/** Database table name to its database column names, from the schema. */
function schemaColumns(): Map<string, Set<string>> {
  const out = new Map<string, Set<string>>();
  for (const model of Prisma.dmmf.datamodel.models) {
    const cols = new Set<string>();
    for (const field of model.fields) {
      if (field.kind !== "object") cols.add(field.dbName ?? field.name);
    }
    out.set(model.dbName ?? model.name, cols);
  }
  return out;
}

/** Each raw SQL template in the source, with interpolations replaced by `?`. */
function rawStatements(source: string): string[] {
  const found: string[] = [];
  const template = /(?:Prisma\.sql|\$queryRaw|\$executeRaw)`([^`]*)`/g;
  for (const match of source.matchAll(template)) {
    found.push(match[1].replace(/\$\{[^}]*\}/g, "?"));
  }
  return found;
}

const KEYWORDS = new Set(["WHERE", "ON", "JOIN", "FOR", "AND", "LIMIT", "ORDER"]);

/** Every identifier in the statements the schema does not have. */
function unknownIdentifiers(statements: string[]): string[] {
  const schema = schemaColumns();
  const problems: string[] = [];
  for (const sql of statements) {
    const aliases = new Map<string, string>();
    const tables: string[] = [];
    for (const m of sql.matchAll(/(?:FROM|JOIN)\s+"(\w+)"(?:\s+(\w+))?/gi)) {
      const table = m[1];
      if (!schema.has(table)) {
        problems.push(`table "${table}" in: ${sql}`);
        continue;
      }
      tables.push(table);
      aliases.set(table, table);
      if (m[2] && !KEYWORDS.has(m[2].toUpperCase())) aliases.set(m[2], table);
    }
    for (const m of sql.matchAll(/(\w+)\."(\w+)"/g)) {
      const table = aliases.get(m[1]);
      if (!table) {
        problems.push(`alias ${m[1]} in: ${sql}`);
      } else if (!schema.get(table)!.has(m[2])) {
        problems.push(`column ${table}."${m[2]}" in: ${sql}`);
      }
    }
    for (const m of sql.matchAll(/(?<![.\w])"(\w+)"/g)) {
      const name = m[1];
      if (schema.has(name) && tables.includes(name)) continue;
      if (!tables.some((t) => schema.get(t)!.has(name))) {
        problems.push(`column "${name}" in: ${sql}`);
      }
    }
  }
  return problems;
}

describe("RA-8011 C1: raw lock SQL is bound to the schema", () => {
  const source = readFileSync(SERVICE, "utf8");
  const statements = rawStatements(source);

  it("finds the lock statements it is meant to check", () => {
    // Positive control: an extractor that matched nothing would pass below.
    expect(statements.some((s) => /FROM "Lead" .*FOR UPDATE/.test(s))).toBe(true);
    expect(statements.some((s) => /FROM "WorkspaceMember" wm .*FOR SHARE OF wm/.test(s))).toBe(true);
    expect(statements.some((s) => /FROM "User" u JOIN "Inspection" i .*FOR SHARE OF u/.test(s))).toBe(true);
    expect(statements.some((s) => /^SET LOCAL lock_timeout/.test(s))).toBe(true);
  });

  it("every table and column in the service's raw SQL exists in the schema", () => {
    expect(unknownIdentifiers(statements)).toEqual([]);
  });

  it("reports a renamed column (planted)", () => {
    const planted = rawStatements(source.replace('wm."userId"', 'wm."memberUserId"'));
    expect(unknownIdentifiers(planted)).toEqual([
      expect.stringContaining('column WorkspaceMember."memberUserId"'),
    ]);
  });

  it("reports a renamed table (planted)", () => {
    const planted = rawStatements(source.replace('FROM "WorkspaceMember" wm', 'FROM "WorkspaceMembers" wm'));
    expect(unknownIdentifiers(planted)).toEqual(
      expect.arrayContaining([expect.stringContaining('table "WorkspaceMembers"')]),
    );
  });

  it("reports a bare column the statement's tables do not have (planted)", () => {
    const planted = rawStatements(source.replace('SELECT "clientId" FROM "Lead"', 'SELECT "clientRef" FROM "Lead"'));
    expect(unknownIdentifiers(planted)).toEqual([expect.stringContaining('column "clientRef"')]);
  });
});
