// RA-8727: the Capacitor packages that the native iOS pins must match are kept
// out of the grouped npm update.
//
// check-release-bootstrap.mjs requires the Swift package pins to equal the
// @capacitor/core version. Dependabot edits only the npm files, so a Capacitor
// bump always needs a hand edit under ios/. Inside the weekly rollup that one
// bump turned the whole pull request red (#2742, 30 updates).
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { parse } from "yaml";

const LOCKSTEP = [
  "@capacitor/android",
  "@capacitor/cli",
  "@capacitor/core",
  "@capacitor/ios",
];
// Plugins have no pin in the guard, so they stay in the weekly rollup.
const ROLLUP = ["@capacitor/camera", "zod"];

const config = parse(
  readFileSync(new URL("../../../.github/dependabot.yml", import.meta.url), "utf8"),
);
const npm = config.updates.find((u) => u["package-ecosystem"] === "npm");

const globs = (patterns, name) =>
  patterns.some((pattern) =>
    new RegExp(
      `^${pattern.split("*").map((p) => p.replace(/[.+?^${}()|[\]\\]/g, "\\$&")).join(".*")}$`,
    ).test(name),
  );

// Dependabot puts a dependency in the first group that accepts it.
const groupFor = (groups, name, updateType) =>
  Object.entries(groups).find(
    ([, rule]) =>
      globs(rule.patterns ?? ["*"], name) &&
      !globs(rule["exclude-patterns"] ?? [], name) &&
      (rule["update-types"] ?? [updateType]).includes(updateType),
  )?.[0] ?? null;

for (const updateType of ["minor", "patch"]) {
  test(`${updateType}: lockstep Capacitor packages share one group of their own`, () => {
    const own = groupFor(npm.groups, "@capacitor/core", updateType);
    assert.notEqual(own, null, "@capacitor/core has no group");
    for (const name of LOCKSTEP) {
      assert.equal(groupFor(npm.groups, name, updateType), own, `${name} is split from core`);
    }
    for (const name of ROLLUP) {
      const other = groupFor(npm.groups, name, updateType);
      assert.notEqual(other, null, `${name} fell out of the grouped update`);
      assert.notEqual(other, own, `${name} shares a pull request with @capacitor/core`);
    }
  });
}

test("a single catch-all group is detected as mixing Capacitor with everything", () => {
  const catchAll = { "minor-and-patch": { "update-types": ["minor", "patch"] } };
  assert.equal(
    groupFor(catchAll, "@capacitor/core", "patch"),
    groupFor(catchAll, "zod", "patch"),
  );
});
