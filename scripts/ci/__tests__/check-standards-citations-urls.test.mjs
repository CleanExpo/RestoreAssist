import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");

// The checker reads its folders relative to the working directory, so each case
// runs it over a throwaway tree that holds one content file.
function check(text) {
  const dir = mkdtempSync(path.join(tmpdir(), "standards-cite-"));
  try {
    mkdirSync(path.join(dir, "data/content"), { recursive: true });
    writeFileSync(path.join(dir, "data/content/x.json"), JSON.stringify({ text }));
    return spawnSync(
      process.execPath,
      [path.join(repo, "node_modules/tsx/dist/cli.mjs"), path.join(repo, "scripts/check-standards-citations.ts")],
      { cwd: dir, encoding: "utf8" },
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

const LINK = "https://cleanfax.com/practical-application-s500-2015-key-terms/";

test("an old edition inside a source link is not a citation", () => {
  const r = check(`See ${LINK} for the older terms.`);
  assert.equal(r.status, 0, r.stderr);
});

test("an old edition in the text beside a link is still caught", () => {
  const r = check(`Under S500:2015, see ${LINK}`);
  assert.equal(r.status, 1, r.stdout + r.stderr);
  assert.match(r.stderr, /1 IICRC citation integrity issue/);
});
