#!/usr/bin/env node
/**
 * Daily dollar check for .github/workflows/learning-harness-nightly.yml.
 *
 * Every harness run may spend up to HARNESS_MAX_USD. This prints `ok=true` only
 * when the limits of every run started in the last 24 hours, this one included,
 * add up to less than US$20 (founder rule for Jev). It counts limits, not real
 * spend, so it can only ever refuse too early.
 *
 * Reads `gh run list --json databaseId,createdAt` on standard input. Anything it
 * cannot read exits 1, which stops the workflow before the paid step.
 */
import { readFileSync } from "node:fs";

const DAY_LIMIT_USD = 20;
const DAY_MS = 24 * 60 * 60 * 1000;

const runs = JSON.parse(readFileSync(0, "utf8"));
const maxUsd = Number(process.env.HARNESS_MAX_USD);
if (!Array.isArray(runs) || !(maxUsd > 0)) throw new Error("Cannot read the run list or HARNESS_MAX_USD");

const since = Date.now() - DAY_MS;
// An unreadable date counts as today: `>=` would drop it.
const recent = new Set(
  runs.filter((r) => !(Date.parse(r.createdAt) < since)).map((r) => String(r.databaseId)),
);
// GitHub may not list this run yet.
recent.add(String(process.env.GITHUB_RUN_ID));

// A re-run keeps its first attempt's id and date, so its earlier spend would not be counted.
const firstAttempt = process.env.GITHUB_RUN_ATTEMPT === "1";
const total = recent.size * maxUsd;
const ok = firstAttempt && total < DAY_LIMIT_USD;
if (!ok) {
  console.log(
    firstAttempt
      ? `::notice title=Learning harness not run::${recent.size} runs in 24 hours could spend US$${total}; the daily limit is under US$${DAY_LIMIT_USD}. No Jev call was made.`
      : "::notice title=Learning harness not run::Re-runs are not allowed, because the first attempt may already have spent. Start a new run instead. No Jev call was made.",
  );
}
console.log(`ok=${ok}`);
