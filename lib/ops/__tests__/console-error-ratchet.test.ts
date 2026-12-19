import { readFileSync, readdirSync, statSync } from "node:fs";
import { join, resolve } from "node:path";
import { describe, expect, it } from "vitest";

/**
 * A bare console.error in an API route reaches the runtime log and nothing
 * else; reportError() (lib/observability.ts) also reaches the error alert
 * digest (lib/ops/error-alert.ts). This ratchet stops the bare calls growing:
 * new code reports through reportError(), and the baseline only goes down.
 * Lower BASELINE when you convert calls; never raise it.
 */
const BASELINE = 306;

const repoRoot = resolve(__dirname, "../../..");

function walk(dir: string, out: string[] = []): string[] {
  for (const name of readdirSync(dir)) {
    const p = join(dir, name);
    if (statSync(p).isDirectory()) {
      if (name === "__tests__" || name === "node_modules") continue;
      walk(p, out);
    } else if (/\.tsx?$/.test(name) && !/\.test\.tsx?$/.test(name)) {
      out.push(p);
    }
  }
  return out;
}

describe("API routes report errors through reportError()", () => {
  it(`no more than ${BASELINE} bare console.error calls under app/api`, () => {
    const count = walk(join(repoRoot, "app/api")).reduce(
      (n, file) => n + (readFileSync(file, "utf8").match(/console\.error\(/g) ?? []).length,
      0,
    );
    expect(count).toBeLessThanOrEqual(BASELINE);
  });
});
