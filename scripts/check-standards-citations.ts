/**
 * Standards-citation integrity gate (STORM #7, hardened RA-7001).
 *
 * Deterministic checks, all fed from the canonical registries so there is a
 * single place to update an edition or add a section:
 *
 *   1. STALE EDITION (source + content literals) — fails if any scanned file
 *      hard-codes an IICRC `S###:YYYY` OR `S###-YYYY` citation whose year
 *      disagrees with STANDARDS_VERSIONS in lib/nir-standards-mapping.ts. Stops
 *      fabricated/stale editions (e.g. the old "S520:2023" — standards-cite-ignore)
 *      from creeping back into code OR the JSON content corpus.
 *
 *   1a. AUSTRALIAN ADOPTION — `AS-IICRC S###:YYYY` is a Standards Australia
 *      publication, a DIFFERENT document from the ANSI original it adopts and with
 *      a different year (AS-IICRC S520:2025 adopts ANSI/IICRC S520:2024). Validated
 *      against AS_IICRC_ADOPTIONS, and matched BEFORE check 1 so the nested ANSI
 *      form inside it is not read as a stale year. Two ways to fail: a wrong
 *      adoption year, and an `AS-IICRC` designation for a standard Standards
 *      Australia has not adopted — the second caught 29 live instances of a
 *      fabricated Australian S500 designation with the wrong year on its first run,
 *      including a published video title.
 *      Australia only; NZ cites the ANSI publication.
 *
 *   2. STALE EDITION (structured JSON corpus) — fails if any object in
 *      scripts/data/*.json carries an `edition` year that disagrees with
 *      STANDARDS_VERSIONS for the standard it names.
 *
 *   3. FABRICATED S500 SECTION — fails if any `S500:YYYY §N…` citation names a
 *      top-level chapter that does not exist in the verified S500 section index
 *      (lib/standards/s500-sections.ts), OR names a subsection that does not
 *      exist WITHIN a fully-transcribed subtree. The S500 index is a PARTIAL
 *      table of contents, so subsection depth is only enforced under the subtrees
 *      listed in S500_COMPLETE_SUBTREES (whose child lists are complete — verified
 *      from the owner's per-chapter PDFs). This catches the known fabrication
 *      class — e.g. §9.3.2 and §10.5.4 — without rejecting real-but-unlisted
 *      subsections elsewhere.
 *
 *   4. FABRICATED S700 CHAPTER — fails if any `S700:YYYY §N…` citation names a
 *      top-level chapter outside 1–11 (the published ANSI/IICRC S700:2025 index;
 *      verified from the owner's licensed S700:2025 document). Subsection depth is
 *      NOT yet enforced for S700 — TODO(RA-7001): add an S700 subsection SSOT and
 *      enforce depth the way S500 does.
 *
 * Editions/sections are read FROM the registries, so those files are the only
 * place a change is needed. Add `standards-cite-ignore` on a line to exempt an
 * intentional literal (e.g. a comment documenting a past mistake).
 *
 * NOT enforced (deliberately): S520/S540/S100 subsection depth (no central
 * subsection SSOT), and S760 (a draft, unpublished IICRC wildfire standard —
 * RestoreAssist does not and should not cite it).
 *
 * Run: pnpm tsx scripts/check-standards-citations.ts
 */
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import {
  AS_IICRC_ADOPTIONS,
  STANDARDS_VERSIONS,
} from "../lib/nir-standards-mapping";
import { S500_SECTIONS } from "../lib/standards/s500-sections";

const ROOTS = [
  "lib",
  "app",
  "components",
  "scripts",
  "types",
  "data/content",
  "prisma",
  "mobile",
  "__tests__",
  "docs",
  "distribution",
  "PROJECTS",
];
// Code + prose + content files that can carry a citation. `.sql` is excluded on
// purpose: applied migrations under prisma/migrations are immutable (editing them
// breaks Prisma's checksum), so that directory is skipped entirely (see walk()).
const EXT = /\.(ts|tsx|md|mdx|json|jsonl|txt|toml|prisma)$/;
// Accept both `S###:YYYY` and the formal `S###-YYYY` designation form.
const CITE = /\bS(100|500|520|540|700)[-:](\d{4})\b/gi;
// The Standards Australia adoption is a DIFFERENT document with a different year
// (e.g. AS-IICRC S520:2025 adopts ANSI/IICRC S520:2024). It must be matched first
// and validated against its own registry, or check 1 reads the AS year as a stale
// ANSI year — which is what used to force `standards-cite-ignore` onto correct
// Australian citations.
// Case-SENSITIVE on purpose, and the one flag on this line that matters: with
// /i the English "…structured as IICRC S500:2025-compliant…"
// (lib/ai/byok-vision-client.ts:9) matches as though "as IICRC" were the
// designation, and the gate demands 2025 for a correct ANSI citation. A real
// designation is always uppercase "AS-IICRC" / "AS IICRC".
const AS_CITE = /\bAS[-\s]?IICRC\s+S(100|500|520|540|700)[-:](\d{4})\b/g;
// Capture the FULL dotted section number so subsection depth can be validated.
const S500_SEC = /\bS500[-:]\d{4}\s*§\s*(\d+(?:\.\d+)*)/gi;
const S700_SEC = /\bS700[-:]\d{4}\s*§\s*(\d+)(?:\.\d+)*/gi;
// A web address is not a citation: a source link keeps whatever the publisher put in
// its slug, old edition years included. Text around it is still checked.
const URL = /https?:\/\/[^\s"'<>)\]]+/gi;
const IGNORE = "standards-cite-ignore";

// TRANSITIONAL (S500:2025 migration, split of PR #2874): while the parts that
// rewrite the remaining S500:2021 literals land, both editions pass this check.
// The final part removes this allowance and adds lib/__tests__/s500-edition.guard.test.ts,
// which then fails the build on any S500:2021.
const TRANSITIONAL_YEARS: Record<string, number[]> = { S500: [2021] };
const yearOk = (key: string, year: number, want: number) =>
  year === want || (TRANSITIONAL_YEARS[key] ?? []).includes(year);

const expectedYear: Record<string, number> = {};
for (const [key, v] of Object.entries(STANDARDS_VERSIONS)) {
  expectedYear[key] = v.year;
}

// Year of the Standards Australia adoption, where one exists. A standard absent
// here has NO Australian adoption, so an `AS-IICRC S###` citation naming it is
// fabricated — a distinct failure from a stale year.
const expectedAsYear: Record<string, number> = {};
for (const [key, v] of Object.entries(AS_IICRC_ADOPTIONS)) {
  expectedAsYear[key] = v.year;
}

// Top-level S500 chapter numbers that actually exist (e.g. "1".."16").
const S500_TOP_LEVELS = new Set(
  Object.keys(S500_SECTIONS).map((k) => k.split(".")[0]),
);

// S500 subtrees whose child list in s500-sections.ts is COMPLETE (verified from
// the owner's per-chapter PDFs). A citation that descends from one of these but
// is not itself a key in S500_SECTIONS is fabricated. §10.4 (Category/Class
// definitions), §10.5 (Initial Contact — has NO numbered subsections), and §9.3
// (Risk Management — has NO numbered subsections) are the known fabrication sites.
const S500_COMPLETE_SUBTREES = ["10.4", "10.5", "9.3"];

// Published ANSI/IICRC S700:2025 top-level chapters (1–11), verified from the
// owner's licensed S700:2025 document.
const S700_TOP_LEVELS = new Set([
  "1",
  "2",
  "3",
  "4",
  "5",
  "6",
  "7",
  "8",
  "9",
  "10",
  "11",
]);

type Violation = { file: string; line: number | null; found: string; expected: string };
const violations: Violation[] = [];

function isFabricatedS500Section(sec: string): string | null {
  const top = sec.split(".")[0];
  if (!S500_TOP_LEVELS.has(top)) {
    return `an S500 section whose top-level chapter exists in lib/standards/s500-sections.ts (§${top} does not)`;
  }
  for (const prefix of S500_COMPLETE_SUBTREES) {
    if (sec === prefix) return null;
    if (sec.startsWith(`${prefix}.`) && !(sec in S500_SECTIONS)) {
      return `a real S500 subsection — §${sec} is not in the fully-transcribed §${prefix} subtree (lib/standards/s500-sections.ts)`;
    }
  }
  return null;
}

function scanText(file: string, text: string): void {
  const lines = text.split("\n");
  lines.forEach((line, i) => {
    if (line.includes(IGNORE)) return;

    // Check 1a — Standards Australia adoptions. Matched BEFORE check 1 so the
    // spans can be excluded from it; `AS-IICRC S500:2025` is correct and must not
    // be read as a stale ANSI year.
    const asSpans: Array<[number, number]> = [];
    for (const m of line.matchAll(AS_CITE)) {
      const [literal, std, year] = m;
      const start = m.index ?? 0;
      asSpans.push([start, start + literal.length]);
      const want = expectedAsYear[`S${std}`];
      if (want === undefined) {
        violations.push({
          file,
          line: i + 1,
          found: literal,
          expected: `no Standards Australia adoption of S${std} exists — cite the ANSI/IICRC publication, or add the adoption to AS_IICRC_ADOPTIONS if one has since been published`,
        });
      } else if (Number(year) !== want) {
        violations.push({
          file,
          line: i + 1,
          found: literal,
          expected: `AS-IICRC S${std}:${want}`,
        });
      }
    }

    const urlSpans = [...line.matchAll(URL)].map(
      (m): [number, number] => [m.index ?? 0, (m.index ?? 0) + m[0].length],
    );

    // Check 1 — stale edition literals (`:` or `-` form).
    for (const m of line.matchAll(CITE)) {
      const [literal, std, year] = m;
      const at = m.index ?? 0;
      // Skip the ANSI-form match nested inside an `AS-IICRC S###:YYYY` literal,
      // which check 1a has already validated against its own registry.
      if (asSpans.some(([lo, hi]) => at >= lo && at < hi)) continue;
      if (urlSpans.some(([lo, hi]) => at >= lo && at < hi)) continue;
      const want = expectedYear[`S${std}`];
      if (want !== undefined && !yearOk(`S${std}`, Number(year), want)) {
        violations.push({
          file,
          line: i + 1,
          found: literal,
          expected: `S${std}:${want}`,
        });
      }
    }

    // Check 3 — fabricated S500 chapter or subsection.
    for (const m of line.matchAll(S500_SEC)) {
      const problem = isFabricatedS500Section(m[1]);
      if (problem) {
        violations.push({ file, line: i + 1, found: `§${m[1]}`, expected: problem });
      }
    }

    // Check 4 — fabricated S700 chapter.
    for (const m of line.matchAll(S700_SEC)) {
      if (!S700_TOP_LEVELS.has(m[1])) {
        violations.push({
          file,
          line: i + 1,
          found: `S700 §${m[1]}`,
          expected: "an S700:2025 chapter in 1–11 (published index)",
        });
      }
    }
  });
}

/** A docs/ record with its date in its path (an audit, a handoff): history, kept as written. */
const DATED_RECORD = /^docs[\\/].*\d{4}-?\d{2}-?\d{2}/;
/**
 * A copy of question bank v0. Its header says to change the bank at its source
 * and never in place. Its clause references are stored, never shown.
 */
const QUESTION_BANK = join("lib", "finishing-engine", "question-bank.ts");

function walk(dir: string, ext: RegExp, onFile: (f: string) => void): void {
  let entries: string[];
  try {
    entries = readdirSync(dir);
  } catch {
    return; // root may not exist in some checkouts — skip
  }
  for (const entry of entries) {
    // Skip build/vendor dirs and prisma/migrations (immutable applied SQL — its
    // inert historical comments must not fail or be edited).
    if (
      entry === "node_modules" ||
      entry === ".next" ||
      entry === "dist" ||
      entry === "migrations" ||
      // Archived docs are historical records, not live citations. They keep the
      // wording they were written with; only live files must match the registry.
      entry === "archive" ||
      entry === "root-archive"
    )
      continue;
    const full = join(dir, entry);
    const st = statSync(full);
    if (st.isDirectory()) walk(full, ext, onFile);
    else if (ext.test(entry) && !DATED_RECORD.test(full) && full !== QUESTION_BANK) onFile(full);
  }
}

/**
 * Check 2 — structured JSON corpus edition fields. Maps `IICRC_S500` → registry
 * key `S500` and validates the `edition` year. Standards absent from the registry
 * are skipped.
 */
function scanJsonEditions(dir: string): void {
  let entries: string[];
  try {
    entries = readdirSync(dir);
  } catch {
    return;
  }
  for (const entry of entries) {
    if (!entry.endsWith(".json")) continue;
    const file = join(dir, entry);
    let parsed: unknown;
    try {
      parsed = JSON.parse(readFileSync(file, "utf8"));
    } catch {
      continue; // not our concern — build/tsc will flag malformed JSON
    }
    if (!Array.isArray(parsed)) continue;
    parsed.forEach((row, idx) => {
      if (row === null || typeof row !== "object") return;
      const std = (row as Record<string, unknown>).standard;
      const edition = (row as Record<string, unknown>).edition;
      if (typeof std !== "string" || typeof edition !== "string") return;
      const registryKey = std.startsWith("IICRC_") ? std.slice("IICRC_".length) : std;
      const want = expectedYear[registryKey];
      if (want === undefined) return; // not centrally pinned — skip
      if (!yearOk(registryKey, Number(edition), want)) {
        violations.push({
          file: `${file} [${idx}]`,
          line: null,
          found: `"${std}" edition "${edition}"`,
          expected: `edition "${want}"`,
        });
      }
    });
  }
}

// Literal scan across all roots: code (.ts/.tsx), docs/prose (.md/.mdx/.txt/.toml),
// the Prisma schema (.prisma), and the JSON/JSONL content corpus — edition and
// section citations live inside string fields there, not just structured columns.
for (const root of ROOTS) {
  walk(root, EXT, (f) => scanText(f, readFileSync(f, "utf8")));
}

scanJsonEditions("scripts/data");

if (violations.length > 0) {
  console.error(
    `\n✖ ${violations.length} IICRC citation integrity issue(s):\n`,
  );
  for (const v of violations) {
    const loc = v.line === null ? v.file : `${v.file}:${v.line}`;
    console.error(`  ${loc}  ${v.found}  → ${v.expected}`);
  }
  console.error(
    `\nFix the literal/edition, derive it via standardCite(), or add "${IGNORE}" if intentional.\n`,
  );
  process.exit(1);
}

console.log(
  "✓ All IICRC citations match STANDARDS_VERSIONS and reference real S500/S700 sections.",
);
