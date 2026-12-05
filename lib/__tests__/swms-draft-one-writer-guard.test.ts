/**
 * RA-8798 guard: one owner for the saved SWMS and its signature.
 *
 * 1. Only lib/swms/sign-swms.ts may touch the SwmsDraft table. Every file
 *    that names the table's Prisma delegate is on a short list below, each
 *    with its reason. A new file that names it fails this test until someone
 *    adds it on purpose, so a second writer of `signedAt` cannot arrive
 *    unseen. (Before RA-8798 the only writer of a signature was a test
 *    fixture, and "Attest stabilisation" refused every claim.)
 * 2. Only lib/swms/client.ts may build the job SWMS address in the browser.
 *
 * Found by reading file text (comments removed), not by a hand-typed list of
 * places to look.
 */
import { readdirSync, readFileSync, statSync, existsSync } from "node:fs";
import { join, relative, sep } from "node:path";
import { describe, expect, it } from "vitest";

const ROOT = process.cwd();
const OWNER = "lib/swms/sign-swms.ts";
const BROWSER_OWNER = "lib/swms/client.ts";
const SCAN = ["app", "components", "hooks", "lib", "scripts", "packages", "mobile"];
const SKIP_DIRS = new Set(["node_modules", ".next", "__tests__", "__mocks__", "dist"]);

/**
 * Every non-test file allowed to name the SwmsDraft delegate, and why.
 * Only the owner writes the table. There is no second writer, fixtures
 * included.
 */
const MAY_NAME_DELEGATE: Record<string, string> = {
  [OWNER]: "the owner: every read and write of the table",
  "lib/progress/guards/stabilisation.ts":
    "names the delegate in its database type only; it asks the owner whether the SWMS is signed",
  "lib/report-experience/evidence-inventory.ts":
    "names the Inspection relation in a table of evidence kinds; it runs no query",
};
const WRITES = "lib/swms/swms-writes.ts";
// The owner's two write functions are reached only through swms-writes.ts,
// which reads the hazards and the role inside the same transaction.
const OWNER_WRITE_IMPORT =
  /import\s*(?:type\s+)?(?:\*\s*as\s+\w+|\{[^}]*\b(?:saveSwmsDraft|signSwms)\b[^}]*\})\s*from\s*["'][^"']*\/sign-swms["']/;

const DELEGATE = /\bswmsDraft\b/;
const DELEGATE_WRITE =
  /\bswmsDraft\s*(?:\?\.|\.)\s*(?:create|createMany|createManyAndReturn|update|updateMany|upsert|delete|deleteMany)\b/;
const RAW_SQL_WRITE =
  /(?:insert\s+into|update|delete\s+from)\s+"?SwmsDraft"?\b/i;

// ".../swms" or ".../swms/sign" as an address. Not the owner's import path,
// not the activity SWMS address (/api/swms/activities), not a folder name in
// a longer path such as "docs/swms/index.md".
const JOB_SWMS_ADDRESS = /(?<!@\/lib)(?<!\.)\/swms(?:\/sign)?(?=[`"'?#\s]|$)/m;

function stripComments(source: string): string {
  return source
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .replace(/(^|[^:"'`\\])\/\/[^\n]*/g, "$1");
}

function walk(dir: string, out: string[]): void {
  for (const name of readdirSync(dir)) {
    if (SKIP_DIRS.has(name)) continue;
    const full = join(dir, name);
    const stat = statSync(full);
    if (stat.isDirectory()) {
      walk(full, out);
    } else if (
      /\.(ts|tsx|js|jsx|mjs|cjs)$/.test(name) &&
      !/\.(test|spec)\./.test(name)
    ) {
      out.push(relative(ROOT, full).split(sep).join("/"));
    }
  }
}

function sourceFiles(): string[] {
  const files: string[] = [];
  for (const dir of SCAN) {
    const full = join(ROOT, dir);
    if (existsSync(full)) walk(full, files);
  }
  return files.sort();
}

const text = (file: string) => stripComments(readFileSync(join(ROOT, file), "utf8"));

describe("the scan reads a real tree", () => {
  it("finds the owner, the routes and the writes file among many files", () => {
    const files = sourceFiles();
    expect(files.length).toBeGreaterThan(1000);
    expect(files).toContain(OWNER);
    expect(files).toContain(BROWSER_OWNER);
    expect(files).toContain("app/api/inspections/[id]/swms/route.ts");
    expect(files).toContain("app/api/inspections/[id]/swms/sign/route.ts");
    expect(files).toContain(WRITES);
  });
});

describe("SwmsDraft has one owner (RA-8798)", () => {
  it("only listed files name the SwmsDraft delegate", () => {
    const naming = sourceFiles().filter((file) => DELEGATE.test(text(file)));
    expect(naming).toEqual(Object.keys(MAY_NAME_DELEGATE).sort());
  });

  it("only the owner writes the table", () => {
    const writers = sourceFiles().filter((file) => {
      const source = text(file);
      return DELEGATE_WRITE.test(source) || RAW_SQL_WRITE.test(source);
    });
    expect(writers).toEqual([OWNER]);
  });

  it("only swms-writes.ts calls the owner's write functions", () => {
    const callers = sourceFiles().filter((file) =>
      OWNER_WRITE_IMPORT.test(text(file)),
    );
    expect(callers).toEqual([WRITES]);
    expect(OWNER_WRITE_IMPORT.test('import { signSwms } from "@/lib/swms/sign-swms";')).toBe(true);
    expect(OWNER_WRITE_IMPORT.test('import * as owner from "./x/sign-swms";')).toBe(true);
    expect(OWNER_WRITE_IMPORT.test('import { swmsRevision } from "./x/sign-swms";')).toBe(false);
    expect(OWNER_WRITE_IMPORT.test('import { signSwms } from "@/lib/swms/client";')).toBe(false);
  });

  it("the stabilisation guard asks the owner and holds no signed-check of its own", () => {
    const guard = text("lib/progress/guards/stabilisation.ts");
    expect(guard).toContain("@/lib/swms/sign-swms");
    expect(guard).toMatch(/\bisSwmsSigned\s*\(/);
    expect(guard).toMatch(/\bloadSwmsSignature\s*\(/);
    expect(guard).not.toMatch(/\bswmsDraft\s*\./);
    expect(guard).not.toMatch(/\?\.signedAt\b/);
  });

  it("the routes write only through swms-writes.ts, inside the scoped write", () => {
    for (const route of [
      "app/api/inspections/[id]/swms/route.ts",
      "app/api/inspections/[id]/swms/sign/route.ts",
    ]) {
      const source = text(route);
      expect(source).toContain("@/lib/swms/swms-writes");
      expect(source).toMatch(/\bassertInspectionAssignedWrite\s*\(/);
      expect(source).not.toMatch(/\bwriteWithinInspectionScope\b/);
      expect(source).not.toMatch(/\bprisma\b/);
    }
    expect(text(WRITES)).toMatch(/\bwriteWithinInspectionScope\s*\(/);
  });

  it("the detectors fire on a planted writer and stay quiet on a reader", () => {
    expect(DELEGATE_WRITE.test("await prisma.swmsDraft.update({ where, data })")).toBe(true);
    expect(DELEGATE_WRITE.test("tx.swmsDraft\n  .upsert({})")).toBe(true);
    expect(DELEGATE_WRITE.test("db.swmsDraft?.updateMany({})")).toBe(true);
    expect(DELEGATE_WRITE.test("await tx.swmsDraft.deleteMany({})")).toBe(true);
    expect(DELEGATE_WRITE.test("await prisma.swmsDraft.findFirst({})")).toBe(false);
    expect(RAW_SQL_WRITE.test('UPDATE "SwmsDraft" SET "signedAt" = now()')).toBe(true);
    expect(RAW_SQL_WRITE.test("insert into SwmsDraft (id) values ('x')")).toBe(true);
    expect(RAW_SQL_WRITE.test('SELECT * FROM "SwmsDraft"')).toBe(false);
    expect(DELEGATE.test("const t = prisma.swmsDraft;")).toBe(true);
    expect(DELEGATE.test('type Db = Pick<PrismaClient, "swmsDraft">')).toBe(true);
    expect(DELEGATE.test(stripComments("// prisma.swmsDraft.update()\nconst a = 1;"))).toBe(false);
  });
});

describe("the job SWMS address has one browser-side caller (RA-8798)", () => {
  it("only the browser owner builds the address", () => {
    const callers = sourceFiles()
      .filter((file) => !file.startsWith("app/api/"))
      .filter((file) => JOB_SWMS_ADDRESS.test(text(file)));
    expect(callers).toEqual([BROWSER_OWNER]);
  });

  it("the panel sends nothing itself", () => {
    const panel = text("components/inspection/SwmsPanel.tsx");
    expect(panel).not.toMatch(/\bfetch\s*\(/);
    expect(panel).toContain("@/lib/swms/client");
  });

  it("the address detector fires on a typed address and ignores the rest", () => {
    expect(JOB_SWMS_ADDRESS.test("fetch(`/api/inspections/${id}/swms`)")).toBe(true);
    expect(JOB_SWMS_ADDRESS.test('const u = "/api/inspections/x/swms/sign";')).toBe(true);
    expect(JOB_SWMS_ADDRESS.test("fetch(`/api/inspections/${id}/swms?x=1`)")).toBe(true);
    expect(JOB_SWMS_ADDRESS.test('fetch("/api/swms/activities")')).toBe(false);
    expect(JOB_SWMS_ADDRESS.test('import { x } from "@/lib/swms/client";')).toBe(false);
    expect(JOB_SWMS_ADDRESS.test('import { x } from "./swms-view";')).toBe(false);
    expect(JOB_SWMS_ADDRESS.test('const doc = "docs/swms/index.md";')).toBe(false);
    expect(JOB_SWMS_ADDRESS.test("href={`/dashboard/inspections/${id}#swms`}")).toBe(false);
  });
});
