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

// Folder -> the subfolders in it that may go live without Phill. Moving a name here is a
// decision that a mistake there cannot touch money, sign-in, customer data, the database, a
// public page or anything sent to a customer.
//
// A folder named here is judged by its own entry below. Where the list has "<folder>*", its
// files all wait for Phill; where it does not, each file is judged by name as well.
const LEFT_OUT = {
  "": ["app", "audit", "components", "docs", "e2e", "tests"],
  "app/": ["dashboard"],
  "app/dashboard/": ["__tests__", "inspections", "learn"],
  "app/dashboard/inspections/": ["__tests__"],
  "components/": [
    "__tests__",
    "dashboard",
    "inspection",
    "inspections",
    "mobile",
    "progress",
    "sketch",
  ],
  "components/inspection/": ["__tests__"],
  "components/inspections/": ["__tests__"],
  "components/progress/": ["__tests__"],
  "components/sketch/": ["__tests__"],
  "components/dashboard/": [
    "__tests__",
    "DashboardInlineNotice.tsx",
    "DashboardListErrorBanner.tsx",
    "DataSourceSwitcher.tsx",
    "InspectionFilters.tsx",
    "ListPagination.tsx",
    "SimpleModeExploreBanner.tsx",
    "Today.tsx",
  ],
  "components/mobile/": [
    "__tests__",
    "MobileNav.tsx",
    "MobilePullToRefresh.tsx",
  ],
  "app/dashboard/learn/": [
    "__tests__",
    "LearnPageClient.tsx",
    "page.tsx",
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
    const entries = new Set();
    for (const file of files) {
      if (!file.startsWith(parent)) continue;
      const [name, ...deeper] = file.slice(parent.length).split("/");
      if (deeper.length > 0) entries.add(`${name}/`);
      else if (!listed.has(`${parent}*`)) entries.add(name);
    }
    for (const entry of entries) {
      const isListed = listed.has(`${parent}${entry}`);
      if (left.includes(entry.replace(/\/$/, "")) === isListed) {
        problems.push(`${parent}${entry} is ${isListed ? "both listed and left out" : "neither listed nor left out"}`);
      }
    }
  }
  return problems;
}

const files = execFileSync("git", ["ls-files", "-z"], { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 })
  .split("\0")
  .filter(Boolean);
const lines = listLines(readFileSync(".github/tier1-paths.txt", "utf8"));

test("every folder and judged file is listed as Tier 1 or named as left out", () => {
  assert.ok(files.length > 1000, "git ls-files returned too few files to judge");
  assert.deepEqual(undecided(files, lines), []);
});

test("a new file is caught where files are judged by name", () => {
  for (const parent of ["components/dashboard/", "components/mobile/", "app/dashboard/learn/"]) {
    assert.deepEqual(undecided([...files, `${parent}PayNow.tsx`], lines), [
      `${parent}PayNow.tsx is neither listed nor left out`,
    ]);
  }
});

test("a new folder at any judged level is caught", () => {
  for (const parent of Object.keys(LEFT_OUT)) {
    assert.deepEqual(undecided([...files, `${parent}brand-new/page.tsx`], lines), [
      `${parent}brand-new/ is neither listed nor left out`,
    ]);
  }
});

test("a removed line is caught", () => {
  for (const line of ["lib/", "prisma/", "app/api/", "app/portal/", "components/pricing/", "app/dashboard/invoices/"]) {
    assert.ok(lines.includes(line), line);
    assert.deepEqual(undecided(files, lines.filter((other) => other !== line)), [
      `${line} is neither listed nor left out`,
    ]);
  }
  assert.notDeepEqual(undecided(files, lines.filter((other) => other !== "app/*")), []);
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
