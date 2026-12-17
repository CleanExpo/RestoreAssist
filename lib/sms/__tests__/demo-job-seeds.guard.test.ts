import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

/**
 * A seeded job must carry `isSample: true`, or a real text could go out for it
 * (lib/sms/demo-job.ts). A new file that creates jobs fails here until it sets
 * the marker or is listed as a route that creates real ones.
 */
const REAL_JOBS = [
  "app/api/inspections/intake/route.ts",
  "app/api/inspections/route.ts",
  "app/api/webhooks/dr-nrpg/route.ts",
];
const CREATES = /\binspection\s*\.\s*(create|createMany|createManyAndReturn|upsert)\s*\(/g;

function sources(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    const path = `${dir}/${e.name}`;
    if (e.isDirectory()) return e.name === "__tests__" || e.name === "node_modules" ? [] : sources(path);
    return /\.(ts|tsx|mts|js|mjs|cjs)$/.test(e.name) && !/\.test\./.test(e.name) ? [path] : [];
  });
}

/** Comments out, then the text of each call up to its closing bracket. */
function calls(text: string): string[] {
  const code = text.replace(/\/\*[\s\S]*?\*\//g, "").replace(/^\s*\/\/.*$/gm, "");
  return [...code.matchAll(CREATES)].map((m) => {
    const start = m.index + m[0].length;
    let depth = 1;
    let i = start;
    for (; i < code.length && depth > 0; i++) depth += code[i] === "(" ? 1 : code[i] === ")" ? -1 : 0;
    return code.slice(start, i);
  });
}

describe("every seeded job is marked as a sample", () => {
  const found = ["app", "lib", "prisma", "scripts"]
    .flatMap(sources)
    .map((path) => ({ path, calls: calls(readFileSync(join(process.cwd(), path), "utf8")) }))
    .filter((f) => f.calls.length > 0);

  it("knows every route that creates real jobs", () => {
    const paths = found.map((f) => f.path);
    for (const real of REAL_JOBS) expect(paths).toContain(real);
  });

  it.each(found.filter((f) => !REAL_JOBS.includes(f.path)).map((f) => [f.path, f.calls] as const))(
    "%s",
    (_path, made) => {
      for (const call of made) expect(call).toMatch(/isSample: true/);
    },
  );
});
