#!/usr/bin/env node
/**
 * CLI entry for the finished-job client check (RA-7968). Always runs `main()`:
 * a main-module guard exits 0 without checking when the script is reached
 * through a symlink (RA-7785).
 *
 *   node scripts/ci/check-finished-job-clients.mjs --clients id,id,...
 *
 * Check: `scripts/ci/lib/finished-job-clients.mjs`.
 */
import { main } from "./lib/finished-job-clients.mjs";

const code = main();
await new Promise((resolve) => process.stdout.write("", resolve));
await new Promise((resolve) => process.stderr.write("", resolve));
process.exit(code);
