// Checks docs/testing/SECTION-TEST-MATRIX.md against the section list in sections.mjs.
//
//   node scripts/test-programme/check-matrix.mjs              check the real matrix
//   node scripts/test-programme/check-matrix.mjs --self-test  prove the checker fails on planted faults
//
// A matrix cell passes when it names at least one test file in backticks that exists on
// disk, or when it starts with "N/A:" followed by a reason. Anything else (empty, "none",
// "gap", a path that does not exist) fails. Every section also needs at least one row in
// the results table whose numbers add up (run = passed + failed + skipped).
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { SECTIONS, TEST_TYPES } from "../sections.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
export const REPO_ROOT = path.resolve(HERE, "../../..");
export const MATRIX_PATH = "docs/testing/SECTION-TEST-MATRIX.md";
const MIN_REASON = 12;
const STRESS_RUNNER = "scripts/test-programme/stress.mjs";

/**
 * Allow-list of what a matrix cell may cite as its test: a test file, or (stress cells only)
 * the stress runner. Existence alone is not evidence: package.json exists too.
 */
function isTestEvidence(type, p) {
  if (/(^|\/)[^/]+\.(test|spec)\.[cm]?[jt]sx?$/.test(p)) return true;
  return type === "stress" && p === STRESS_RUNNER;
}

function block(text, name) {
  const m = text.match(new RegExp(`<!-- ${name}:start -->([\\s\\S]*?)<!-- ${name}:end -->`));
  return m ? m[1] : null;
}

function rows(tableText) {
  return tableText
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l.startsWith("|") && !/^\|\s*-/.test(l))
    .map((l) => l.replace(/^\|/, "").replace(/\|$/, "").split("|").map((c) => c.trim()))
    .slice(1); // header row
}

/** Returns a list of problems; an empty list means the matrix passes. */
export function checkMatrix(text, { exists = (p) => existsSync(path.join(REPO_ROOT, p)) } = {}) {
  const problems = [];
  const matrix = block(text, "matrix");
  if (matrix === null) return ["no <!-- matrix:start --> ... <!-- matrix:end --> block"];
  const seen = new Map();
  for (const cells of rows(matrix)) {
    const id = (cells[0].match(/`([a-z0-9-]+)`/) || [])[1];
    if (!id) {
      problems.push(`matrix row without a backticked section id: ${cells[0]}`);
      continue;
    }
    if (seen.has(id)) problems.push(`section ${id} appears twice`);
    seen.set(id, cells.slice(1));
  }
  for (const s of SECTIONS) {
    const cells = seen.get(s.id);
    if (!cells) {
      problems.push(`section ${s.id} has no matrix row`);
      continue;
    }
    if (cells.length !== TEST_TYPES.length) {
      problems.push(`section ${s.id} has ${cells.length} type cells, expected ${TEST_TYPES.length}`);
      continue;
    }
    TEST_TYPES.forEach((type, i) => {
      const cell = cells[i] ?? "";
      if (/^N\/A:/i.test(cell)) {
        const reason = cell.replace(/^N\/A:/i, "").trim();
        if (reason.length < MIN_REASON) problems.push(`${s.id} / ${type}: N/A without a real reason`);
        return;
      }
      const paths = [...cell.matchAll(/`([^`\s]+\.[a-z]{1,4})(?::[^`]*)?`/gi)].map((m) => m[1]);
      if (paths.length === 0) {
        problems.push(`${s.id} / ${type}: names no test file and is not N/A ("${cell.slice(0, 60)}")`);
        return;
      }
      for (const p of paths) {
        if (!isTestEvidence(type, p)) problems.push(`${s.id} / ${type}: ${p} is not a test file (*.test.* or *.spec.*${type === "stress" ? `, or ${STRESS_RUNNER}` : ""})`);
        else if (!exists(p)) problems.push(`${s.id} / ${type}: ${p} does not exist`);
      }
    });
  }
  for (const id of seen.keys()) if (!SECTIONS.some((s) => s.id === id)) problems.push(`matrix row ${id} is not a known section`);

  const results = block(text, "results");
  if (results === null) {
    problems.push("no <!-- results:start --> ... <!-- results:end --> block");
    return problems;
  }
  const withNumbers = new Set();
  for (const cells of rows(results)) {
    const id = (cells[0].match(/`([a-z0-9-]+)`/) || [])[1];
    const [run, passed, failed, skipped] = cells.slice(2, 6).map((c) => Number(c));
    if (!id) continue;
    if ([run, passed, failed, skipped].some((n) => !Number.isInteger(n) || n < 0)) {
      problems.push(`results row for ${id} (${cells[1]}) has non-numeric counts`);
      continue;
    }
    if (run !== passed + failed + skipped) {
      problems.push(`results row for ${id} (${cells[1]}): run ${run} != passed ${passed} + failed ${failed} + skipped ${skipped}`);
      continue;
    }
    if (run === 0) {
      problems.push(`results row for ${id} (${cells[1]}) records no test run; a row of zeros is not evidence`);
      continue;
    }
    withNumbers.add(id);
  }
  for (const s of SECTIONS) if (!withNumbers.has(s.id)) problems.push(`section ${s.id} has no results row with numbers`);
  return problems;
}

export function selfTest() {
  const ids = SECTIONS.map((s) => s.id);
  const okCell = "`real/test.spec.ts`";
  // package.json and the stress runner "exist" here, so a refusal of them can only come from the allow-list.
  const exists = (p) => p === "real/test.spec.ts" || p === "package.json" || p === STRESS_RUNNER;
  const capIdx = TEST_TYPES.indexOf("capability");
  const stressIdx = TEST_TYPES.indexOf("stress");
  const withCell = (idx, cell) => [mrow(ids[0], TEST_TYPES.map((_, i) => (i === idx ? cell : okCell))), ...full().slice(1)];
  const head = "| Section | " + TEST_TYPES.join(" | ") + " |\n|---|" + TEST_TYPES.map(() => "---").join("|") + "|\n";
  const mrow = (id, cells) => `| \`${id}\` name | ${cells.join(" | ")} |`;
  const rhead = "| Section | Type | Run | Passed | Failed | Skipped | Source |\n|---|---|---|---|---|---|---|\n";
  const rrow = (id, nums = [3, 2, 1, 0]) => `| \`${id}\` | capability | ${nums.join(" | ")} | log |`;
  const build = ({ matrixRows, resultRows }) =>
    `<!-- matrix:start -->\n${head}${matrixRows.join("\n")}\n<!-- matrix:end -->\n<!-- results:start -->\n${rhead}${resultRows.join("\n")}\n<!-- results:end -->\n`;
  const full = () => ids.map((id) => mrow(id, TEST_TYPES.map(() => okCell)));
  const allResults = () => ids.map((id) => rrow(id));
  const cases = [
    { name: "clean matrix passes", text: build({ matrixRows: full(), resultRows: allResults() }), want: 0 },
    { name: "missing section", text: build({ matrixRows: full().slice(1), resultRows: allResults() }), want: 1 },
    {
      name: "empty cell",
      text: build({ matrixRows: [mrow(ids[0], ["", ...TEST_TYPES.slice(1).map(() => okCell)]), ...full().slice(1)], resultRows: allResults() }),
      want: 1,
    },
    {
      name: "phantom test path",
      text: build({ matrixRows: [mrow(ids[0], ["`no/such.spec.ts`", ...TEST_TYPES.slice(1).map(() => okCell)]), ...full().slice(1)], resultRows: allResults() }),
      want: 1,
    },
    {
      name: "N/A without a reason",
      text: build({ matrixRows: [mrow(ids[0], ["N/A:", ...TEST_TYPES.slice(1).map(() => okCell)]), ...full().slice(1)], resultRows: allResults() }),
      want: 1,
    },
    {
      name: "gap written as text",
      text: build({ matrixRows: [mrow(ids[0], ["GAP - nothing covers this", ...TEST_TYPES.slice(1).map(() => okCell)]), ...full().slice(1)], resultRows: allResults() }),
      want: 1,
    },
    { name: "missing results row", text: build({ matrixRows: full(), resultRows: allResults().slice(1) }), want: 1 },
    { name: "results that do not add up", text: build({ matrixRows: full(), resultRows: [rrow(ids[0], [5, 2, 1, 0]), ...allResults().slice(1)] }), want: 1 },
    { name: "results row of zeros", text: build({ matrixRows: full(), resultRows: [rrow(ids[0], [0, 0, 0, 0]), ...allResults().slice(1)] }), want: 1 },
    { name: "an existing non-test file cited as a test", text: build({ matrixRows: withCell(capIdx, "`package.json`"), resultRows: allResults() }), want: 1 },
    { name: "stress runner cited outside a stress cell", text: build({ matrixRows: withCell(capIdx, `\`${STRESS_RUNNER}\``), resultRows: allResults() }), want: 1 },
    { name: "stress runner in a stress cell passes", text: build({ matrixRows: withCell(stressIdx, `\`${STRESS_RUNNER}\` (job list)`), resultRows: allResults() }), want: 0 },
    {
      name: "N/A with a reason passes",
      text: build({ matrixRows: [mrow(ids[0], ["N/A: this section has no endpoints of its own to load", ...TEST_TYPES.slice(1).map(() => okCell)]), ...full().slice(1)], resultRows: allResults() }),
      want: 0,
    },
  ];
  let bad = 0;
  for (const c of cases) {
    const got = checkMatrix(c.text, { exists }).length > 0 ? 1 : 0;
    const pass = got === c.want;
    if (!pass) bad++;
    console.log(`${pass ? "ok  " : "FAIL"} ${c.name} (expected ${c.want ? "refused" : "accepted"}, got ${got ? "refused" : "accepted"})`);
  }
  console.log(bad ? `self-test FAILED: ${bad} case(s)` : `self-test passed: ${cases.length} cases`);
  return bad ? 1 : 0;
}

/** CLI body: returns the exit code. */
export function main(argv) {
  if (argv.includes("--self-test")) return selfTest();
  const file = path.join(REPO_ROOT, MATRIX_PATH);
  if (!existsSync(file)) {
    console.error(`check-matrix: ${MATRIX_PATH} does not exist`);
    return 1;
  }
  const problems = checkMatrix(readFileSync(file, "utf8"));
  if (problems.length) {
    console.error(`check-matrix: ${problems.length} problem(s)`);
    for (const p of problems) console.error(`  - ${p}`);
    return 1;
  }
  console.log(`check-matrix: ${SECTIONS.length} sections x ${TEST_TYPES.length} types, every cell covered or N/A with a reason; results present for every section`);
  return 0;
}
