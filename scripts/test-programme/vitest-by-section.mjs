#!/usr/bin/env node
// CLI entry. It always runs main(): there is deliberately no is-this-the-main-module
// check (RA-7785). The logic lives in ./lib/vitest-by-section.mjs.
//
//   node scripts/test-programme/vitest-by-section.mjs <report.json> [<rerun.json> ...] [--source "<label>"] [--json]
//
// Exit: 0 only when at least one test passed and nothing failed; 1 otherwise (the rows are
// still printed); 2 for a wrong command line.
//
// Make a report with:
//   node node_modules/vitest/vitest.mjs run --config config/vitest.config.js \
//     --reporter=default --reporter=json --outputFile.json=vitest.json
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { countBySection, mergeReports, refusals, toMarkdownRows, totals } from "./lib/vitest-by-section.mjs";

function main(argv) {
  const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
  const files = [];
  let source = "vitest JSON report";
  let asJson = false;
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === "--source") source = argv[++i];
    else if (argv[i] === "--json") asJson = true;
    else files.push(argv[i]);
  }
  if (files.length === 0) {
    console.error("usage: vitest-by-section.mjs <report.json> [<rerun.json> ...] [--source label] [--json]");
    return 2;
  }
  const reports = files.map((f) => JSON.parse(readFileSync(f, "utf8")));
  const rows = countBySection(mergeReports(reports, repoRoot));
  if (asJson) console.log(JSON.stringify(Object.fromEntries(rows), null, 2));
  else for (const line of toMarkdownRows(rows, source)) console.log(line);
  const total = totals(rows);
  console.error(`vitest-by-section: ${total.run} tests counted, ${total.passed} passed, ${total.failed} failed`);
  const why = refusals(reports, rows);
  if (why.length) console.error(`vitest-by-section: NOT A PASS: ${why.join("; ")}`);
  return why.length ? 1 : 0;
}

const code = main(process.argv.slice(2));
await new Promise((resolve) => process.stdout.write("", resolve));
await new Promise((resolve) => process.stderr.write("", resolve));
process.exit(code);
