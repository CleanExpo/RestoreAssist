import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

/**
 * A seeded job must carry `isSample: true`, or a real text could go out for it
 * (lib/sms/demo-job.ts). A new file that creates jobs fails here until it sets
 * the marker or is listed as a route that creates real ones.
 */
const REAL_JOBS = [
  "app/api/inspections/intake/route.ts",
  "app/api/inspections/route.ts",
  "app/api/webhooks/dr-nrpg/route.ts",
];
const CREATES = /\binspection\s*\.\s*(create|createMany|createManyAndReturn|upsert)\s*\(/g;

function sources(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    const path = `${dir}/${e.name}`;
    if (e.isDirectory()) return e.name === "__tests__" || e.name === "node_modules" ? [] : sources(path);
    return /\.(ts|tsx|mts|js|mjs|cjs)$/.test(e.name) && !/\.test\./.test(e.name) ? [path] : [];
  });
}

const OPEN = "([{";
const CLOSE = ")]}";

/** The text from the bracket at `start` to the one that closes it. */
function bracketed(code: string, start: number): string {
  let depth = 0;
  for (let i = start; i < code.length; i++) {
    if (OPEN.includes(code[i])) depth++;
    else if (CLOSE.includes(code[i]) && --depth === 0) return code.slice(start, i + 1);
  }
  return code.slice(start);
}

/** An object's own text, with every nested bracket emptied. */
function ownText(object: string): string {
  let depth = 0;
  return [...object]
    .filter((c) => {
      if (OPEN.includes(c)) return ++depth <= 1;
      if (CLOSE.includes(c)) return --depth < 1;
      return depth <= 1;
    })
    .join("");
}

/** The value written as `key: {...}` or `key: [...]` directly in this object, not deeper. */
function literalAt(object: string, key: string): string | null {
  let depth = 0;
  for (let i = 0; i < object.length; i++) {
    if (OPEN.includes(object[i])) depth++;
    else if (CLOSE.includes(object[i])) depth--;
    else if (depth === 1 && !/[\w$.]/.test(object[i - 1])) {
      const found = new RegExp(`^${key}\\s*:\\s*(?=[\\[{])`).exec(object.slice(i));
      if (found) return bracketed(object, i + found[0].length);
    }
  }
  return null;
}

/**
 * For each job a file creates: does the row itself say `isSample: true`? Only
 * what is written when the job is CREATED counts, not an upsert's update or a
 * linked record. A row built elsewhere and passed in by name counts as unmarked.
 */
function createsMarked(text: string): boolean[] {
  const code = text.replace(/\/\*[\s\S]*?\*\//g, "").replace(/^\s*\/\/.*$/gm, "");
  return [...code.matchAll(CREATES)].flatMap((m) => {
    const args = bracketed(code, m.index + m[0].length - 1);
    const row = literalAt(args.slice(1, -1).trim(), m[1] === "upsert" ? "create" : "data");
    if (!row) return [false];
    const rows = row.startsWith("[") ? rowsOf(row) : [row];
    return rows.length > 0 ? rows.map((one) => /\bisSample: true\b/.test(ownText(one))) : [false];
  });
}

function rowsOf(array: string): string[] {
  const rows: string[] = [];
  for (let i = 1; i < array.length; i++) {
    if (array[i] !== "{") continue;
    rows.push(bracketed(array, i));
    i += rows[rows.length - 1].length - 1;
  }
  return rows;
}

describe("every seeded job is marked as a sample", () => {
  const found = ["app", "lib", "prisma", "scripts"]
    .flatMap(sources)
    .map((path) => ({ path, marked: createsMarked(readFileSync(join(process.cwd(), path), "utf8")) }))
    .filter((f) => f.marked.length > 0);

  it("knows every route that creates real jobs", () => {
    const paths = found.map((f) => f.path);
    for (const real of REAL_JOBS) expect(paths).toContain(real);
  });

  it.each(found.filter((f) => !REAL_JOBS.includes(f.path)).map((f) => [f.path, f.marked] as const))(
    "%s",
    (_path, marked) => {
      expect(marked).not.toContain(false);
    },
  );

  it.each([
    ["create", `tx.inspection.create({ data: { id, isSample: true } })`, [true]],
    ["create without it", `tx.inspection.create({ data: { id } })`, [false]],
    ["upsert", `prisma.inspection.upsert({ where: { id }, create: { ...ins, isSample: true }, update: {} })`, [true]],
    ["upsert with it only in update", `prisma.inspection.upsert({ where: { id }, create: { id: \`V1-\${id}\` }, update: { isSample: true } })`, [false]],
    ["only on a linked record", `tx.inspection.create({ data: { id, client: { create: { isSample: true } } } })`, [false]],
    ["only in what is read back", `tx.inspection.create({ data: { id }, select: { isSample: true } })`, [false]],
    ["several rows, one without it", `tx.inspection.createMany({ data: [{ id: "a", isSample: true }, { id: "b" }] })`, [true, false]],
    ["a row passed in by name", `tx.inspection.create({ data: row })`, [false]],
    ["turned off", `tx.inspection.create({ data: { id, isSample: false } })`, [false]],
  ])("reads the created row itself: %s", (_what, code, marked) => {
    expect(createsMarked(code)).toEqual(marked);
  });
});
