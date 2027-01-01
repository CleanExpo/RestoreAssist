// UNI-4306: a safe pull request merges itself, and merging publishes the site. The classifier
// treats a path that is not listed as safe, so a new folder would be safe by accident. This test
// makes each folder a decision: listed in .github/tier1-paths.txt (waits for Phill) or named
// below (may go live by itself). It compares folder names with list lines and never matches
// globs: skills-library's tier_classify.py is the one owner of how a glob matches.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import test from "node:test";
import { parse } from "yaml";

// Folder -> the subfolders in it that may go live without Phill: tests and internal documents,
// never code that runs on the live site. (Eleven hand-picked "display only" screens were left out
// at first; review showed they carried addresses, Xero records and sign-in, so none are now.)
// A folder named here that is not itself all tests or documents has its own entry.
const LEFT_OUT = {
  "": ["app", "audit", "components", "docs", "e2e", "tests"],
  "app/": ["dashboard"],
  "app/dashboard/": ["__tests__", "inspections"],
  "components/": [
    "__tests__",
    "dashboard",
    "inspection",
    "inspections",
    "mobile",
    "progress",
    "sketch",
  ],
  "app/dashboard/inspections/": ["__tests__"],
  "components/dashboard/": ["__tests__"],
  "components/inspection/": ["__tests__"],
  "components/inspections/": ["__tests__"],
  "components/mobile/": ["__tests__"],
  "components/progress/": ["__tests__"],
  "components/sketch/": ["__tests__"],
  "docs/": [
    "architecture",
    "audit",
    "audits",
    "deps",
    "design",
    "discovery",
    "engineering",
    "findings",
    "handoff",
    "harness",
    "harness-runs",
    "intent",
    "internal",
    "legacy",
    "mapping-v2",
    "mission-reports",
    "native-capacitor-notes",
    "observability",
    "one-setup-path",
    "planning",
    "production-grade-implementation",
    "projects",
    "research",
    "root-archive",
    "session-handoffs",
    "ship-chain",
    "specs",
    "superpowers",
    "testing",
    "tooling",
  ],
};

const listLines = (text) =>
  text
    .split("\n")
    .map((line) => line.split("#")[0].trim())
    .filter(Boolean);

// Every reason the list and the folders disagree. `files` are repository-relative paths.
export function undecided(files, lines) {
  const listed = new Set(lines);
  const problems = [];
  for (const [parent, left] of Object.entries(LEFT_OUT)) {
    if (!listed.has(`${parent}*`)) problems.push(`${parent}* is not listed, so files there are not covered`);
    const folders = new Set(
      files
        .filter((file) => file.startsWith(parent) && file.slice(parent.length).includes("/"))
        .map((file) => file.slice(parent.length).split("/")[0]),
    );
    for (const folder of folders) {
      const isListed = listed.has(`${parent}${folder}/`);
      if (left.includes(folder) === isListed) {
        problems.push(`${parent}${folder}/ is ${isListed ? "both listed and left out" : "neither listed nor left out"}`);
      }
    }
  }
  return problems;
}

const files = execFileSync("git", ["ls-files", "-z"], { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 })
  .split("\0")
  .filter(Boolean);
const lines = listLines(readFileSync(".github/tier1-paths.txt", "utf8"));

test("every folder is listed as Tier 1 or named as left out", () => {
  assert.ok(files.length > 1000, "git ls-files returned too few files to judge");
  assert.deepEqual(undecided(files, lines), []);
});

test("a new folder at any judged level is caught", () => {
  for (const parent of Object.keys(LEFT_OUT)) {
    assert.deepEqual(undecided([...files, `${parent}brand-new/page.tsx`], lines), [
      `${parent}brand-new/ is neither listed nor left out`,
    ]);
  }
});

test("removing any folder line, or any line for a folder's own files, is caught", () => {
  const judged = lines.filter(
    (line) => Object.keys(LEFT_OUT).some((parent) => line === `${parent}*`) || (line.endsWith("/") && !line.includes("*")),
  );
  assert.ok(judged.length > 150, `only ${judged.length} lines judged`);
  for (const line of judged) {
    assert.equal(undecided(files, lines.filter((other) => other !== line)).length, 1, line);
  }
});

test("nothing left out is live code", () => {
  const tests = /(^|\/)(__tests__|tests|e2e|audit|docs)\//;
  const open = files.filter((file) =>
    Object.entries(LEFT_OUT).some(([parent, left]) =>
      left.some((name) => file.startsWith(`${parent}${name}/`) && !(`${parent}${name}/` in LEFT_OUT)),
    ),
  );
  assert.ok(open.length > 500, `only ${open.length} files left out`);
  assert.deepEqual(open.filter((file) => !tests.test(file)), []);
});

test("the caller pins one skills-library commit for both the workflow and its scripts", () => {
  const job = parse(readFileSync(".github/workflows/tier2-auto-merge.yml", "utf8")).jobs["auto-merge"];
  const [name, commit] = job.uses.split("@");
  assert.equal(name, "CleanExpo/skills-library/.github/workflows/tier2-auto-merge-reusable.yml");
  assert.match(commit, /^[0-9a-f]{40}$/);
  assert.equal(job.with["scripts-ref"], commit);
  assert.equal(JSON.parse(job.with.runner), "ubuntu-latest");
  assert.equal(job.secrets, undefined);
});

test("only the release gate's account may publish a receipt", () => {
  assert.deepEqual(listLines(readFileSync(".github/receipt-publishers.txt", "utf8")), ["CleanExpo"]);
});
