// CI guard for the three-persona walkthrough addresses (scripts/test-programme/check-walkthrough-addresses.mjs).
// The walkthrough itself only runs by hand, so without this the reserved-domain drift could return unseen.
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { scan, findReserved, readReal } from "../lib/walkthrough-addresses.mjs";

const CLI = fileURLToPath(new URL("../check-walkthrough-addresses.mjs", import.meta.url));

test("the real walkthrough files use only walkthroughEmail() addresses", () => {
  const out = execFileSync(process.execPath, [CLI], { encoding: "utf8" });
  assert.equal(JSON.parse(out).findings, 0);
});

test("the checker's own planted-fault self-test passes", () => {
  const r = spawnSync(process.execPath, [CLI, "--self-test"], { encoding: "utf8" });
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.equal(JSON.parse(r.stdout).failed, 0);
});

test("a reserved address is found and a real domain is not", () => {
  assert.equal(findReserved("const e = `a-${RUN}@example.com`;", "x").length, 1);
  assert.equal(findReserved('const e = "t@test.local";', "x").length, 1);
  assert.equal(findReserved('const e = "e2e-tenant-b@restoreassist.app";', "x").length, 0);
});

test("planted: an address assembled from pieces is refused (allow-list, not a list of bad domains)", () => {
  // Codex discovery repro at 638a23052: `"x@" + "example.com"` in owner.spec.ts exited 0.
  const real = readReal();
  const spec = "e2e/walkthrough/owner.spec.ts";
  for (const planted of ['const planted = "x@" + "example.com";', "const planted = `${local}@${domain}`;", "const planted = ['x', 'acme.test'].join('@');"]) {
    const kinds = scan({ ...real, [spec]: `${real[spec]}\n${planted}\n` }).map((f) => f.kind);
    assert.ok(kinds.includes("unlisted-at-sign"), `${planted} -> ${kinds.join(",") || "clean"}`);
  }
});

test("the allow-listed @ uses stay accepted (control)", () => {
  const real = readReal();
  const spec = "e2e/walkthrough/client.spec.ts";
  for (const fine of ['} from "@playwright/test";', 'import { x } from "@playwright/test";', 'const TENANT_B_EMAIL = "e2e-tenant-b@restoreassist.app";']) {
    assert.deepEqual(scan({ ...real, [spec]: `${real[spec]}\n${fine}\n` }), [], fine);
  }
});

test("missing files are reported, never read as clean", () => {
  const kinds = scan({}).map((f) => f.kind);
  assert.ok(kinds.includes("recorder-missing"));
  assert.ok(kinds.includes("spec-missing"));
});
