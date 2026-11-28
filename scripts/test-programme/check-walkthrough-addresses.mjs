#!/usr/bin/env node
// CLI entry. It always runs main(): there is deliberately no is-this-the-main-module
// check (RA-7785). The logic lives in ./lib/walkthrough-addresses.mjs.
//
//   node scripts/test-programme/check-walkthrough-addresses.mjs              scan the real walkthrough files
//   node scripts/test-programme/check-walkthrough-addresses.mjs --self-test  prove the scan refuses planted faults
import { main } from "./lib/walkthrough-addresses.mjs";

const code = main(process.argv.slice(2));
await new Promise((resolve) => process.stdout.write("", resolve));
await new Promise((resolve) => process.stderr.write("", resolve));
process.exit(code);
