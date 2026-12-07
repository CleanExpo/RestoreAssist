import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { afterAll, describe, expect, it } from "vitest";

/**
 * RA-8959, end to end through the real scripts/run-smoke.mjs.
 *
 * The production branch only runs for the exact origin https://restoreassist.app,
 * so this preloads a fetch stub (node --import) and answers /api/health,
 * /api/health/migrations and /api/health/reference-data from a scenario in the
 * environment. Nothing leaves the machine.
 *
 * Round 1 of review found that a stale production build, which has no
 * reference-data route yet, would turn the fifteen-minute availability watch
 * red on a 404. These cases pin the intended outcomes:
 *   stale + route missing    -> warning, exit 0
 *   stale + zero templates   -> exit 1
 *   fresh + route missing    -> exit 1
 *   fresh + zero templates   -> exit 1
 *   fresh + templates        -> exit 0
 */

const EXPECTED_SHA = "a".repeat(40);
const OLDER_SHA = "b".repeat(40);
const FINGERPRINT = "c".repeat(64);

const dir = mkdtempSync(join(tmpdir(), "ra8959-smoke-"));
const stubPath = join(dir, "fetch-stub.mjs");
writeFileSync(
  stubPath,
  `
const scenario = JSON.parse(process.env.RA8959_SCENARIO);
function json(url, status, body) {
  const res = new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
  Object.defineProperty(res, "url", { value: url });
  return res;
}
globalThis.fetch = async (input) => {
  const url = String(input);
  const path = new URL(url).pathname;
  if (path === "/api/health") {
    return json(url, 200, { status: "ok", deploymentSha: scenario.deployedSha });
  }
  if (path === "/api/health/migrations") {
    return json(url, 200, {
      status: "ok",
      counts: { applied: 3, failed: 0, rolled_back: 0, total: 3 },
      databaseFingerprint: "${FINGERPRINT}",
      migrationLedgerFingerprint: "${"d".repeat(64)}",
    });
  }
  if (path === "/api/health/reference-data") {
    if (scenario.reference === "absent") {
      const res = new Response("Not Found", { status: 404, headers: { "content-type": "text/html" } });
      Object.defineProperty(res, "url", { value: url });
      return res;
    }
    const n = scenario.reference;
    return json(url, n > 0 ? 200 : 503, {
      status: n > 0 ? "ok" : "missing",
      counts: { activeAuthorityFormTemplates: n },
      missing: n > 0 ? [] : ["activeAuthorityFormTemplates"],
    });
  }
  throw new Error("unexpected fetch " + url);
};
`,
);

afterAll(() => rmSync(dir, { recursive: true, force: true }));

function runSmoke(scenario: { deployedSha: string; reference: number | "absent" }) {
  const result = spawnSync(
    process.execPath,
    [
      "--import",
      pathToFileURL(stubPath).href,
      join(process.cwd(), "scripts", "run-smoke.mjs"),
      "https://restoreassist.app",
      "--allow-stale",
      "--preflight-only",
    ],
    {
      encoding: "utf8",
      timeout: 60_000,
      env: {
        PATH: process.env.PATH,
        HOME: process.env.HOME,
        RA8959_SCENARIO: JSON.stringify(scenario),
        EXPECTED_DEPLOYMENT_SHA: EXPECTED_SHA,
        EXPECTED_DATABASE_FINGERPRINT: FINGERPRINT,
      },
    },
  );
  return { code: result.status, output: `${result.stdout}\n${result.stderr}` };
}

describe("run-smoke.mjs reference-data preflight (RA-8959)", () => {
  it("does not raise an outage when a stale build has no reference-data route yet", () => {
    const { code, output } = runSmoke({ deployedSha: OLDER_SHA, reference: "absent" });
    expect(output).toMatch(/Reference-data preflight not run/);
    expect(code).toBe(0);
  });

  it("fails when a stale build reports zero active templates", () => {
    const { code, output } = runSmoke({ deployedSha: OLDER_SHA, reference: 0 });
    expect(output).toMatch(/zero active authority form templates/);
    expect(code).toBe(1);
  });

  it("fails when the current build is missing the reference-data route", () => {
    const { code, output } = runSmoke({ deployedSha: EXPECTED_SHA, reference: "absent" });
    expect(output).toMatch(/Reference-data preflight failed/);
    expect(code).toBe(1);
  });

  it("fails when the current build reports zero active templates", () => {
    const { code, output } = runSmoke({ deployedSha: EXPECTED_SHA, reference: 0 });
    expect(output).toMatch(/zero active authority form templates/);
    expect(code).toBe(1);
  });

  it("passes when the current build reports active templates", () => {
    const { code, output } = runSmoke({ deployedSha: EXPECTED_SHA, reference: 10 });
    expect(output).toMatch(/Reference-data preflight passed: 10 active/);
    expect(code).toBe(0);
  });
});
