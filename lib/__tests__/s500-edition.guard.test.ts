/**
 * S500 edition guard.
 *
 * Founder ruling (AGENTS.md, Phill McGurk, 14/12/2026): "Where the water
 * damage standard is cited, it is AS-IICRC S500:2025. Never" the 5th-edition
 * ANSI year.
 *
 * The superseded year has been removed by hand more than ten times and kept
 * coming back through prompts, seeds, templates and copy. This test fails the
 * build the moment any spelling of it reappears in a live source file: colon,
 * dash, space, comma, parentheses or underscore between S500 and the year, with
 * or without an IICRC / ANSI/IICRC / AS-IICRC prefix (see the samples below).
 *
 * Out of scope: docs/ (history and research records), prisma/migrations
 * (applied SQL is immutable), build output and dependencies.
 *
 * Owner ruling (Phill McGurk, 17/12/2026): customer and insurer surfaces show
 * "Reference standard: AS-IICRC S500:2025" with no compliance claim. The last
 * test fails if "in accordance with ... S500" returns to a product surface.
 *
 * The forbidden year is assembled from pieces below so this file never
 * matches its own pattern.
 */
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative, resolve } from "node:path";
import { describe, expect, it } from "vitest";

const REPO_ROOT = resolve(__dirname, "../..");

const SCAN_ROOTS = [
  "app",
  "lib",
  "components",
  "data",
  "prisma",
  "mobile",
  "scripts",
  "types",
  "public",
];

const SKIP_DIRS = new Set([
  "node_modules",
  ".next",
  ".git",
  "dist",
  "build",
  "migrations",
  "coverage",
]);

const TEXT_EXT =
  /\.(ts|tsx|js|jsx|mjs|cjs|json|jsonl|md|mdx|txt|html|hbs|prisma|sql|yml|yaml|toml|csv)$/i;

const SELF = resolve(__filename);

/**
 * A copy of question bank v0. Its header says to change the bank at its source
 * and never in place. Its clause references are stored, never shown.
 */
const QUESTION_BANK = join(REPO_ROOT, "lib/finishing-engine/question-bank.ts");

const OLD_YEAR = ["20", "21"].join("");
const STD = ["S", "500"].join("");

/** S500 followed, within a short gap of separators, by the superseded year. */
const FORBIDDEN = new RegExp(
  `\\b${STD}\\s*(?:[:\\-_,]|\\(|\\s)\\s*\\(?\\s*${OLD_YEAR}\\b`,
  "i",
);

/** A compliance phrase followed, in the same sentence, by S500. */
const CLAIM_PHRASES = [
  ["in", "accordance", "with"],
  ["prepared", "per"],
  ["compliant", "with"],
  ["complies", "with"],
  ["conforms", "to"],
  ["comply", "with"],
  ["performed", "to"],
  ["performed", "in", "accordance"],
  ["meets"],
  ["meet", "the"],
  ["dried", "to", "the"],
].map((words) => words.join("\\s+"));
const ACCORDANCE_CLAIM_SOURCE = `\\b(?:${CLAIM_PHRASES.join("|")})\\b[^.\\n]{0,60}\\b${STD}\\b`;
const ACCORDANCE_CLAIM = new RegExp(ACCORDANCE_CLAIM_SOURCE, "i");
const ACCORDANCE_CLAIM_G = new RegExp(ACCORDANCE_CLAIM_SOURCE, "gi");

/** Product surfaces customers and insurers can see (tests excluded). */
const CLAIM_ROOTS = [
  "app",
  "components",
  "lib",
  "data/content",
  "public",
  "prisma",
];

function walk(dir: string, out: string[]): void {
  let entries: string[];
  try {
    entries = readdirSync(dir);
  } catch {
    return;
  }
  for (const entry of entries) {
    if (SKIP_DIRS.has(entry)) continue;
    const full = join(dir, entry);
    const st = statSync(full);
    if (st.isDirectory()) walk(full, out);
    else if (TEXT_EXT.test(entry) && st.size < 5_000_000) out.push(full);
  }
}

function findViolations(): string[] {
  const files: string[] = [];
  for (const root of SCAN_ROOTS) walk(join(REPO_ROOT, root), files);
  const hits: string[] = [];
  for (const file of files) {
    if (resolve(file) === SELF || file === QUESTION_BANK) continue;
    const text = readFileSync(file, "utf8");
    if (!FORBIDDEN.test(text)) continue;
    text.split(/\r?\n/).forEach((line, i) => {
      if (FORBIDDEN.test(line)) {
        hits.push(
          `${relative(REPO_ROOT, file)}:${i + 1}  ${line.trim().slice(0, 140)}`,
        );
      }
    });
  }
  return hits;
}

function findAccordanceClaims(): string[] {
  const files: string[] = [];
  for (const root of CLAIM_ROOTS) walk(join(REPO_ROOT, root), files);
  const hits: string[] = [];
  for (const file of files) {
    if (resolve(file) === SELF) continue;
    if (/[\\/]__tests__[\\/]|\.(test|spec)\.[cm]?[jt]sx?$/.test(file)) continue;
    if (relative(REPO_ROOT, file).replace(/\\/g, "/") in CLAIM_ALLOWED) continue;
    // Join string concatenations ("..." +\n "...") and wrapped JSX text so
    // a claim split across source lines is still read as one sentence.
    const joined = collapseSourceText(readFileSync(file, "utf8"));
    const m = ACCORDANCE_CLAIM_G.exec(joined);
    ACCORDANCE_CLAIM_G.lastIndex = 0;
    if (m) {
      hits.push(
        `${relative(REPO_ROOT, file)}  ${joined.slice(m.index, m.index + 140)}`,
      );
    }
  }
  return hits;
}

/**
 * Files whose "comply with ... S500" wording is not a claim about RestoreAssist
 * output. Keep this list short and give the reason.
 */
const CLAIM_ALLOWED: Record<string, string> = {
  // The user's own obligation in the terms of service, not a product claim.
  "app/terms/page.tsx": "user responsibility clause",
  // Instructions to the model inside a prompt (internal, owner ruling 17/12/2026).
  "lib/services/ai/generate-enhanced-report.ts": "AI prompt instruction",
};

function collapseSourceText(text: string): string {
  return text
    .replace(/["'`]\s*\+\s*\r?\n\s*["'`]/g, "")
    .replace(/\{\s*["']\s["']\s*\}/g, " ")
    .replace(/\s*\r?\n\s*/g, " ");
}

describe("S500 edition guard (founder ruling 14/12/2026)", () => {
  it("the pattern catches every known spelling of the superseded edition", () => {
    const samples = [
      `${STD}:${OLD_YEAR}`,
      `IICRC ${STD}:${OLD_YEAR} §10.4.1`,
      `ANSI/IICRC ${STD}-${OLD_YEAR}`,
      `AS-IICRC ${STD}:${OLD_YEAR}`,
      `${STD} ${OLD_YEAR}`,
      `${STD} (${OLD_YEAR})`,
      `${STD}, ${OLD_YEAR}`,
      `${STD}: ${OLD_YEAR}`,
      `${STD}_${OLD_YEAR}`,
      `s500:${OLD_YEAR}`,
    ];
    for (const s of samples) expect(FORBIDDEN.test(s), s).toBe(true);
  });

  it("the pattern leaves the current edition alone", () => {
    for (const s of [
      "AS-IICRC S500:2025",
      "IICRC S500:2025 §12.5.7",
      "S500-2025",
      "S100:2021", // a different standard
    ]) {
      expect(FORBIDDEN.test(s), s).toBe(false);
    }
  });

  it("the claim pattern catches the old insurer footer wording", () => {
    expect(
      ACCORDANCE_CLAIM.test(
        `This report has been prepared in accordance with IICRC ${STD}:2025`,
      ),
    ).toBe(true);
    expect(
      ACCORDANCE_CLAIM.test(`Prepared per AS-IICRC ${STD}:2025 (5th ed.)`),
    ).toBe(true);
    expect(
      ACCORDANCE_CLAIM.test(
        collapseSourceText(
          `"measured in accordance with manufacturer specifications and " +\n      "IICRC ${STD}:2025 guidelines."`,
        ),
      ),
    ).toBe(true);
    expect(ACCORDANCE_CLAIM.test(`This report meets ${STD}:2025`)).toBe(true);
    expect(ACCORDANCE_CLAIM.test("Reference standard: AS-IICRC S500:2025")).toBe(
      false,
    );
  });

  it("no product surface claims work was done in accordance with S500 (owner ruling 17/12/2026)", () => {
    const hits = findAccordanceClaims();
    expect(
      hits,
      `Use "Reference standard: AS-IICRC S500:2025" with no compliance claim. Found:\n${hits.join("\n")}`,
    ).toEqual([]);
  });

  it("no live source file cites the superseded S500 edition", () => {
    const hits = findViolations();
    expect(
      hits,
      `Cite AS-IICRC S500:2025 (AGENTS.md founder ruling). Found:\n${hits.join("\n")}`,
    ).toEqual([]);
  });
});
