/**
 * RA-8755: the Sketch E2E job serves a production build (`next start`), and a
 * production server refuses every request unless each name in
 * lib/env-check.ts REQUIRED_VARS is set ("Cannot start in production without").
 * `next dev` never ran that check, so a missing name used to go unnoticed; the
 * first production-mode run failed on CLIENT_PORTAL_JWT_SECRET.
 *
 * This test reads REQUIRED_VARS itself, so a name added there later fails here
 * until the workflow sets it too.
 */
import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { REQUIRED_VARS } from "@/lib/env-check";

const repoRoot = path.resolve(__dirname, "../..");
const workflow = readFileSync(path.join(repoRoot, ".github/workflows/sketch-e2e.yml"), "utf8");

/** Names in the job-level `env:` block (four-space `env:`, six-space keys). */
function jobEnvNames(text: string): Set<string> {
  const lines = text.split("\n");
  const start = lines.findIndex((l) => l === "    env:");
  expect(start, "jobs.<job>.env block not found").toBeGreaterThan(-1);
  const names = new Set<string>();
  for (const line of lines.slice(start + 1)) {
    if (line.trim() === "" || /^\s*#/.test(line)) continue;
    const m = /^ {6}([A-Z0-9_]+):/.exec(line);
    if (!m) {
      if (/^ {0,5}\S/.test(line)) break; // left the env block
      continue;
    }
    names.add(m[1]);
  }
  return names;
}

/** Names a step writes into $GITHUB_ENV, as `printf 'NAME=...' >> "$GITHUB_ENV"`. */
function stepEnvNames(text: string): Set<string> {
  const names = new Set<string>();
  for (const m of text.matchAll(/printf '([A-Z0-9_]+)=[^']*'[^\n]*>>\s*"\$GITHUB_ENV"/g)) {
    names.add(m[1]);
  }
  return names;
}

describe("Sketch E2E sets every production-required env var", () => {
  it("covers lib/env-check.ts REQUIRED_VARS", () => {
    const set = new Set([...jobEnvNames(workflow), ...stepEnvNames(workflow)]);
    const missing = REQUIRED_VARS.filter((name) => !set.has(name));
    expect(missing).toEqual([]);
  });

  it("control: the readers find names that are there and miss ones that are not", () => {
    const sample = [
      "jobs:",
      "  e2e:",
      "    env:",
      "      # a comment",
      "      DATABASE_URL: postgresql://x",
      "      NEXTAUTH_SECRET: x",
      "    steps:",
      "      - run: printf 'NEXTAUTH_URL=http://localhost:%s\\n' \"$P\" >> \"$GITHUB_ENV\"",
      "      - env:",
      "          STEP_ONLY: x",
    ].join("\n");
    expect([...jobEnvNames(sample)].sort()).toEqual(["DATABASE_URL", "NEXTAUTH_SECRET"]);
    expect([...stepEnvNames(sample)]).toEqual(["NEXTAUTH_URL"]);
  });
});
