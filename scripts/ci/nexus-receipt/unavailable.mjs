#!/usr/bin/env node
/**
 * CLI entry for RA-9235 (see ./unavailable-lib.mjs). Always runs main(): no
 * import.meta.url / argv guard (RA-7785).
 */
import { main } from './unavailable-lib.mjs';
const code = main(process.argv.slice(2));
await new Promise((resolve) => process.stdout.write('', resolve));
process.exit(code);
