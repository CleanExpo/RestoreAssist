/**
 * RA-8886 / RA-8887 — design guard for the "body id trusted without an owner
 * check" kind.
 *
 * The defect kind: a route checks the id in its URL, then reads a SECOND id
 * from the request body (`body.clientId`, `body.inspectionId`, ...) and uses it
 * without asking whether the caller may reach that record. Three instances
 * were found one after another (RA-8680, RA-8886, RA-8887), so patching the
 * next instance is not enough. This guard makes the kind visible at review
 * time instead:
 *
 *   - every `body.<x>Id` / `body.<x>Ids` read in `app/api/**` /route.ts must be
 *     listed in `body-foreign-id-allowlist.json`;
 *   - a listing says why it is safe: "covered" names the ownership check and
 *     the test requires that token to appear in the named source file,
 *     "exempt" gives a reason (not a tenant record), "open" gives the ticket
 *     that tracks a known gap;
 *   - a new unlisted read fails CI, and a listing with no matching read fails
 *     too (so the file cannot rot).
 *
 * NAMED LIMITS (stated, not hidden; each is why the list is a floor, not proof):
 *   1. Only the literal `body.<x>Id(s)` shape is scanned. An id read through a
 *      destructure (`const { reportId } = await request.json()`) or a parsed
 *      schema object is NOT seen. About fifty route files read ids that way.
 *   2. "Covered" proves the named token is present in the named file. It does
 *      not prove the token runs before the write on every path. Review does.
 *   3. Every route that reads such an id is listed, whether it writes or only
 *      reads, because a read can also leak (RA-8680 is a read).
 */
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative, resolve } from "node:path";
import { describe, expect, it } from "vitest";
import ts from "typescript";

const repoRoot = resolve(__dirname, "..", "..", "..");
const apiRoot = join(repoRoot, "app", "api");

type Entry =
  | { file: string; field: string; status: "covered"; check: string; checkIn?: string }
  | { file: string; field: string; status: "exempt"; reason: string }
  | { file: string; field: string; status: "open"; ticket: string };

interface Allowlist {
  entries: Entry[];
}

/**
 * Drops comments, so a `body.xId` mentioned in prose is not a read.
 *
 * Uses the TypeScript parser, not a regex: a regex cannot tell `//` inside a
 * string ("a // b") from a real comment, and dropped the rest of that line,
 * hiding any body id read after it. Every comment is leading trivia of some
 * token, so collecting each token's leading comment ranges finds them all,
 * while strings, template literals and regex literals stay untouched.
 */
export function stripComments(source: string): string {
  const file = ts.createSourceFile(
    "route.ts",
    source,
    ts.ScriptTarget.Latest,
    true,
    ts.ScriptKind.TS,
  );
  const ranges = new Map<number, number>();
  const visit = (node: ts.Node): void => {
    if (
      node.kind >= ts.SyntaxKind.FirstJSDocNode &&
      node.kind <= ts.SyntaxKind.LastJSDocNode
    ) {
      return;
    }
    const children = node.getChildren(file);
    if (children.length === 0) {
      for (const range of ts.getLeadingCommentRanges(source, node.pos) ?? []) {
        ranges.set(range.pos, range.end);
      }
      return;
    }
    children.forEach(visit);
  };
  visit(file);
  let out = "";
  let at = 0;
  for (const [pos, end] of [...ranges].sort((a, b) => a[0] - b[0])) {
    if (pos < at) continue;
    out += `${source.slice(at, pos)} `;
    at = end;
  }
  return out + source.slice(at);
}

export function findBodyIds(source: string): string[] {
  const found = new Set<string>();
  const pattern = /\bbody\??\.([A-Za-z]+Ids?)\b/g;
  for (const match of stripComments(source).matchAll(pattern)) {
    found.add(match[1]);
  }
  return [...found].sort();
}

function listRouteFiles(dir: string, out: string[] = []): string[] {
  for (const name of readdirSync(dir).sort()) {
    const full = join(dir, name);
    if (statSync(full).isDirectory()) {
      if (name === "node_modules") continue;
      listRouteFiles(full, out);
    } else if (name === "route.ts") {
      out.push(relative(repoRoot, full).split("\\").join("/"));
    }
  }
  return out;
}

export interface Evaluation {
  violations: string[];
  pairs: number;
}

/**
 * Pure: judges route sources against the allow-list. `read` returns a source
 * file by repo-relative path (so the control tests can hand it a modified copy
 * without touching the real file).
 */
export function evaluate(
  routeFiles: string[],
  read: (file: string) => string,
  allowlist: Allowlist,
): Evaluation {
  const violations: string[] = [];
  const seen = new Set<string>();
  const key = (file: string, field: string) => `${file} :: ${field}`;

  for (const file of routeFiles) {
    for (const field of findBodyIds(read(file))) seen.add(key(file, field));
  }

  const listed = new Set<string>();
  for (const entry of allowlist.entries) {
    const k = key(entry.file, entry.field);
    if (listed.has(k)) violations.push(`duplicate allow-list entry: ${k}`);
    listed.add(k);
    if (!seen.has(k)) {
      violations.push(`stale allow-list entry (no such read any more): ${k}`);
      continue;
    }
    if (entry.status === "covered") {
      const where = entry.checkIn ?? entry.file;
      let source = "";
      try {
        source = stripComments(read(where));
      } catch {
        violations.push(`covered entry names an unreadable file: ${k} -> ${where}`);
        continue;
      }
      if (!entry.check || !source.includes(entry.check)) {
        violations.push(
          `ownership check "${entry.check}" is not in ${where}, so ${k} is no longer covered`,
        );
      }
    } else if (entry.status === "exempt") {
      if (!entry.reason || entry.reason.trim().length < 20) {
        violations.push(`exempt entry needs a real reason: ${k}`);
      }
    } else if (entry.status === "open") {
      if (!/^RA-\d+$/.test(entry.ticket ?? "")) {
        violations.push(`open entry needs a ticket id like RA-1234: ${k}`);
      }
    } else {
      violations.push(`unknown status on ${k}`);
    }
  }

  for (const k of [...seen].sort()) {
    if (!listed.has(k)) {
      violations.push(
        `UNLISTED body-supplied id: ${k}. Check that the caller may reach this ` +
          `record BEFORE any write (see userOwnsClient, canLinkRecord, ` +
          `assertInspectionTenancy), then add it to app/api/__tests__/body-foreign-id-allowlist.json.`,
      );
    }
  }
  return { violations, pairs: seen.size };
}

const allowlist = JSON.parse(
  readFileSync(join(apiRoot, "__tests__", "body-foreign-id-allowlist.json"), "utf8"),
) as Allowlist;
const routeFiles = listRouteFiles(apiRoot);
const readReal = (file: string) => readFileSync(join(repoRoot, file), "utf8");

describe("body-supplied foreign ids (RA-8886 / RA-8887 design guard)", () => {
  it("the scan actually sees routes and ids (positive control)", () => {
    const result = evaluate(routeFiles, readReal, allowlist);
    expect(routeFiles.length).toBeGreaterThan(300);
    expect(result.pairs).toBeGreaterThan(30);
  });

  it("every body.<x>Id read is listed with a reason it is safe", () => {
    const result = evaluate(routeFiles, readReal, allowlist);
    expect(result.violations).toEqual([]);
  });

  it("goes red when a covered route loses its ownership check", () => {
    const canonical = "app/api/inspections/[id]/canonical/route.ts";
    const read = (file: string) =>
      file === canonical
        ? readReal(file).split("userOwnsClient").join("noCheckHere")
        : readReal(file);
    const result = evaluate(routeFiles, read, allowlist);
    expect(
      result.violations.some(
        (v) =>
          v.startsWith('ownership check "userOwnsClient"') &&
          v.includes(canonical),
      ),
    ).toBe(true);
    // ...and nothing else changed: the unmodified tree is clean.
    expect(evaluate(routeFiles, readReal, allowlist).violations).toEqual([]);
  });

  it("goes red when a route starts reading a new, unlisted body id", () => {
    const target = "app/api/authorisations/route.ts";
    const read = (file: string) =>
      file === target
        ? `${readReal(file)}\nconst x = body.someNewRecordId;\n`
        : readReal(file);
    const result = evaluate(routeFiles, read, allowlist);
    expect(result.violations.some((v) => v.startsWith("UNLISTED") && v.includes("someNewRecordId"))).toBe(
      true,
    );
  });

  it("goes red when a new route file reads a body id", () => {
    const fake = "app/api/brand-new/route.ts";
    const read = (file: string) =>
      file === fake ? "const a = body.clientId; prisma.job.create({ data: { clientId: a } });" : readReal(file);
    const result = evaluate([...routeFiles, fake], read, allowlist);
    expect(result.violations.some((v) => v.startsWith("UNLISTED") && v.includes(fake))).toBe(true);
  });

  it("goes red on a stale entry", () => {
    const stale: Allowlist = {
      entries: [
        ...allowlist.entries,
        {
          file: "app/api/authorisations/route.ts",
          field: "neverReadId",
          status: "exempt",
          reason: "this entry names a field no route reads any more",
        },
      ],
    };
    const result = evaluate(routeFiles, readReal, stale);
    expect(result.violations.some((v) => v.startsWith("stale allow-list entry"))).toBe(true);
  });

  it("a string containing // or /* does not hide a later read", () => {
    expect(
      findBodyIds('const s = "a // b"; const id = body.clientId;'),
    ).toEqual(["clientId"]);
    expect(
      findBodyIds("const u = 'x/*'; const id = body.reportId; const v = '*/';"),
    ).toEqual(["reportId"]);
    expect(
      findBodyIds("const t = `see // ${body.inspectionId}`;"),
    ).toEqual(["inspectionId"]);
  });

  it("an id mentioned only in a comment is not a read", () => {
    expect(findBodyIds("// was body.tenantId\n/* body.userId */ const a = 1;")).toEqual([]);
    expect(findBodyIds("const a = body?.targetUserId; const b = body.reportIds;")).toEqual([
      "reportIds",
      "targetUserId",
    ]);
  });
});
