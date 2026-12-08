#!/usr/bin/env node
// CLI entry. It always runs main(): see scripts/ci/run-mjs-tests.mjs (RA-7785).
// The logic lives in ./lib/secrets-scan-tracked-tree.mjs.
import { main } from "./lib/secrets-scan-tracked-tree.mjs";

const code = main(process.env);
await new Promise((resolve) => process.stdout.write("", resolve));
await new Promise((resolve) => process.stderr.write("", resolve));
process.exit(code);
