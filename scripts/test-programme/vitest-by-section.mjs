#!/usr/bin/env node
// CLI entry. It always runs main(): there is deliberately no is-this-the-main-module
// check (RA-7785). The logic lives in ./lib/vitest-by-section.mjs.
//
//   node scripts/test-programme/vitest-by-section.mjs <report.json> [<rerun.json> ...] [--source "<label>"] [--json]
//
// Make a report with:
//   node node_modules/vitest/vitest.mjs run --config config/vitest.config.js \
//     --reporter=default --reporter=json --outputFile.json=vitest.json
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { countBySection, mergeReports, toMarkdownRows } from "./lib/vitest-by-section.mjs";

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
  const rows = countBySection(mergeReports(files.map((f) => JSON.parse(readFileSync(f, "utf8"))), repoRoot));
  if (asJson) console.log(JSON.stringify(Object.fromEntries(rows), null, 2));
  else for (const line of toMarkdownRows(rows, source)) console.log(line);
  const total = [...rows.values()].reduce((t, r) => ({ run: t.run + r.run, failed: t.failed + r.failed }), { run: 0, failed: 0 });
  console.error(`vitest-by-section: ${total.run} tests counted, ${total.failed} failed`);
  return 0;
}

const code = main(process.argv.slice(2));
await new Promise((resolve) => process.stdout.write("", resolve));
await new Promise((resolve) => process.stderr.write("", resolve));
process.exit(code);
