#!/usr/bin/env node
// CLI entry. It always runs main(): there is deliberately no is-this-the-main-module
// check, because Node resolves a symlink in the module URL but not in the process
// arguments, and such a check silently skips the gate and exits 0 (RA-7785).
// The logic lives in ./lib/purge-edge-cache.mjs; import that, never this file.
import { main } from "./lib/purge-edge-cache.mjs";

const code = await main();
// Exit once main() has returned and stdio has flushed (RA-7785).
await new Promise((resolve) => process.stdout.write("", resolve));
await new Promise((resolve) => process.stderr.write("", resolve));
process.exit(code);
