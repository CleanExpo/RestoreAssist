/**
 * D-01 (audit 2026-12-21) — founder ruling R1, Phill McGurk, 21/12/2026:
 * "The free trial gives 10 report credits (not 50)."
 *
 * The trial grant and the paid plan's monthly allowance used to be ONE
 * constant (RA-7714), so the trial gave the same 50 the $99 plan includes each
 * month. The ruling splits them: the trial gives 10, the paid plan keeps 50.
 *
 * This guard covers three things a config-only test cannot:
 *   1. the single owner (PRICING_CONFIG.free.trialReportCredits) says 10;
 *   2. the paid monthly allowance did NOT move with it;
 *   3. no shipped customer copy (app/, components/, public/, help content)
 *      states a different trial number as a literal — the live /solutions page
 *      and the 30-in-30 campaign page both typed "50" by hand.
 *
 * Existing trial users keep whatever balance they were given; this ruling
 * changes new sign-ups only (no data migration).
 */
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { PRICING_CONFIG } from "@/lib/pricing";

/** The founder's number, stated once here so the copy scan is red on the old grant too. */
const RULED_TRIAL_CREDITS = 10;
const repoRoot = join(__dirname, "..", "..");
const SCAN_DIRS = ["app", "components", "public", "data/content/help"];
const SKIP = new Set(["node_modules", "__tests__", ".next", "dist"]);
const EXT = /\.(tsx?|html|txt|mdx?|json)$/;

function files(dir: string, acc: string[] = []): string[] {
  let entries: string[];
  try {
    entries = readdirSync(dir);
  } catch {
    return acc;
  }
  for (const entry of entries) {
    if (SKIP.has(entry)) continue;
    const full = join(dir, entry);
    if (statSync(full).isDirectory()) files(full, acc);
    else if (EXT.test(entry) && !/\.test\./.test(entry)) acc.push(full);
  }
  return acc;
}

/** A report/credit count stated next to the words trial or pilot. */
const TRIAL_CLAIM =
  /\b(?:free trial|trial|pilot)\b([^"'`\n<]{0,40}?)\b(\d{1,3})\b(\s*(?:free\s+)?(?:inspection\s+)?(?:report|credit))/gi;

function isCommentLine(line: string): boolean {
  return /^\s*(\/\/|\/\*|\*|\{\/\*)/.test(line);
}

function trialClaims(
  text: string,
): Array<{ line: number; stated: number; match: string }> {
  const out: Array<{ line: number; stated: number; match: string }> = [];
  text.split("\n").forEach((line, i) => {
    if (isCommentLine(line)) return;
    for (const m of line.matchAll(TRIAL_CLAIM)) {
      const before = m[1] ?? "";
      // A runtime value ("${trialReports} report") is not a literal claim.
      if (before.includes("${") || before.includes("{")) continue;
      // "15-day trial" style lengths are days, not credits.
      if (/day/i.test(before)) {
        const afterDay = before.split(/day/i).pop() ?? "";
        if (!/[a-z]/i.test(afterDay) && !/,/.test(afterDay)) continue;
      }
      out.push({ line: i + 1, stated: Number(m[2]), match: m[0] });
    }
  });
  return out;
}

describe("D-01 — founder ruling R1: the trial gives 10 report credits", () => {
  it("the single owner grants 10 trial report credits", () => {
    expect(PRICING_CONFIG.free.trialReportCredits).toBe(RULED_TRIAL_CREDITS);
    expect(PRICING_CONFIG.free.reportLimit).toBe(10);
  });

  it("the paid $99 plan keeps its own 50-report monthly allowance", () => {
    expect(PRICING_CONFIG.pricing.monthly.reportLimit).toBe(50);
    expect(PRICING_CONFIG.pricing.monthly.features[0]).toMatch(
      /^50 inspection reports per month$/,
    );
  });

  it("the trial copy in the owner says 10", () => {
    const { free } = PRICING_CONFIG;
    expect(free.description).toContain("10 inspection report credits");
    expect(free.features).toContain("10 inspection report credits");
  });

  it("no customer surface states a different trial credit number as a literal", () => {
    const granted = RULED_TRIAL_CREDITS;
    const offenders: string[] = [];
    for (const dir of SCAN_DIRS) {
      for (const file of files(join(repoRoot, dir))) {
        for (const claim of trialClaims(readFileSync(file, "utf8"))) {
          if (claim.stated === granted) continue;
          offenders.push(
            `${file.replace(`${repoRoot}/`, "")}:${claim.line} says ${claim.stated} — "${claim.match.trim()}"`,
          );
        }
      }
    }
    expect(offenders, offenders.join("\n")).toEqual([]);
  });

  it("the scanner sees a wrong trial number (negative control)", () => {
    const planted = [
      "Start free — 15-day trial, 50 reports, no credit card",
      "Start a free 15-day pilot with 50 inspection report credits",
    ].join("\n");
    expect(trialClaims(planted).map((c) => c.stated)).toEqual([50, 50]);
    // and lets the right number and a runtime value through
    expect(
      trialClaims(
        "15-day trial, 10 reports\ntrial grants ${n} report credits",
      ).map((c) => c.stated),
    ).toEqual([10]);
  });
});
