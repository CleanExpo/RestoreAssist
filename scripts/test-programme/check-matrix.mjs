#!/usr/bin/env node
// CLI entry. It always runs main(): there is deliberately no is-this-the-main-module
// check (RA-7785). The logic lives in ./lib/matrix.mjs.
//
//   node scripts/test-programme/check-matrix.mjs              check docs/testing/SECTION-TEST-MATRIX.md
//   node scripts/test-programme/check-matrix.mjs --self-test  prove the checker refuses planted faults
import { main } from "./lib/matrix.mjs";

const code = main(process.argv.slice(2));
await new Promise((resolve) => process.stdout.write("", resolve));
await new Promise((resolve) => process.stderr.write("", resolve));
process.exit(code);
