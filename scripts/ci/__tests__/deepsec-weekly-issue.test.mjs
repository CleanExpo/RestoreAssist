// RA-8856: the weekly security job filed every failure as "Weekly production
// dependency findings". In all 14 scheduled runs from 31 Aug to 30 Nov 2026 the
// dependency audit passed and the secret scan failed, so 14 issues named the
// wrong check. This runs the workflow's own shell steps against stand-in tools,
// so what is asserted is what GitHub would run.
//
// DEEPSEC_WORKFLOW points the same assertions at another copy of the workflow
// (used to show they fail on the version before the fix).
import { test } from "node:test";
import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { tmpdir } from "node:os";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "..");
const WORKFLOW = process.env.DEEPSEC_WORKFLOW ?? join(ROOT, ".github", "workflows", "deepsec-weekly.yml");
const RUN_URL = "https://github.com/example/repo/actions/runs/1";

/** The steps of the single job, read by indentation (no YAML parser is a dependency here). */
function parseSteps(text) {
  const lines = text.split("\n");
  const start = lines.findIndex((l) => /^ {4}steps:\s*$/.test(l));
  assert.ok(start >= 0, "no steps block found");
  const blocks = [];
  for (const line of lines.slice(start + 1)) {
    if (/^ {6}- /.test(line)) blocks.push([line.replace(/^ {6}- /, "        ")]);
    else if (blocks.length) blocks.at(-1).push(line);
  }
  return blocks.map((block) => {
    const step = { env: {}, run: "" };
    for (let i = 0; i < block.length; i += 1) {
      const key = /^ {8}([a-z-]+):\s*(.*)$/.exec(block[i]);
      if (!key) continue;
      const [, name, value] = key;
      if (name === "run" && value === "|") {
        const body = [];
        while (i + 1 < block.length && (block[i + 1] === "" || block[i + 1].startsWith(" ".repeat(10)))) {
          body.push(block[(i += 1)].slice(10));
        }
        step.run = body.join("\n");
      } else if (name === "env") {
        while (i + 1 < block.length && block[i + 1].startsWith(" ".repeat(10))) {
          const pair = /^ {10}([A-Za-z0-9_]+):\s*(.*)$/.exec(block[(i += 1)]);
          if (pair) step.env[pair[1]] = pair[2];
        }
      } else step[name] = value;
    }
    return step;
  });
}

const steps = () => parseSteps(readFileSync(WORKFLOW, "utf8"));

function stepNamed(pattern) {
  const found = steps().filter((s) => pattern.test(s.name ?? ""));
  assert.equal(found.length, 1, `expected one step named ${pattern}`);
  return found[0];
}

function issueStep() {
  const found = steps().filter((s) => s.run.includes("gh issue create"));
  assert.equal(found.length, 1, "expected exactly one step that files an issue");
  return found[0];
}

function expand(value, contexts) {
  return value.replace(/\$\{\{\s*([^}]+?)\s*\}\}/g, (_, expression) => {
    const step = /^steps\.([\w-]+)\.(outcome|outputs\.([\w-]+))$/.exec(expression);
    if (step) {
      const data = contexts[step[1]];
      return (step[3] ? data?.outputs?.[step[3]] : data?.outcome) ?? "";
    }
    const fixed = {
      "github.server_url": "https://github.com",
      "github.repository": "example/repo",
      "github.run_id": "1",
      "secrets.GITHUB_TOKEN": "stand-in-token",
    };
    assert.ok(expression in fixed, `unhandled workflow expression: ${expression}`);
    return fixed[expression];
  });
}

/** A scratch directory under whatever temporary folder the runner assigns. */
function sandbox(fn) {
  const box = mkdtempSync(join(tmpdir(), "deepsec-"));
  try {
    mkdirSync(join(box, "bin"));
    mkdirSync(join(box, "tmp"));
    writeFileSync(join(box, "output"), "");
    return fn(box);
  } finally {
    rmSync(box, { recursive: true, force: true });
  }
}

function stub(box, name, script) {
  writeFileSync(join(box, "bin", name), `#!/bin/sh\n${script}\n`);
  chmodSync(join(box, "bin", name), 0o755);
}

/** Run a step's script the way GitHub's default shell does (`bash -e`). */
function runScript(box, script, env = {}) {
  writeFileSync(join(box, "step.sh"), script);
  return spawnSync("bash", ["-e", join(box, "step.sh")], {
    cwd: box,
    encoding: "utf8",
    env: {
      PATH: `${join(box, "bin")}:/usr/bin:/bin`,
      RUNNER_TEMP: join(box, "tmp"),
      GITHUB_OUTPUT: join(box, "output"),
      ...env,
    },
  });
}

const passed = () => ({ outcome: "success" });
const failed = (outputs = {}) => ({ outcome: "failure", outputs });
const skipped = () => ({ outcome: "skipped" });
const allPass = () => ({
  checkout: passed(),
  node: passed(),
  install: passed(),
  bootstrap: passed(),
  audit: { outcome: "success", outputs: { code: "0" } },
  secrets: { outcome: "success", outputs: { result: "clean" } },
});

/** Run the issue step for one set of step results and return the issue it files. */
function fileIssue(overrides) {
  const contexts = { ...allPass(), ...overrides };
  const step = issueStep();
  return sandbox((box) => {
    stub(box, "gh", 'for a in "$@"; do printf \'%s\\0\' "$a" >> "$GH_LOG"; done\nprintf \'\\001\' >> "$GH_LOG"');
    const env = { GH_LOG: join(box, "gh.log") };
    for (const [key, value] of Object.entries(step.env)) env[key] = expand(value, contexts);
    const result = runScript(box, expand(step.run, contexts), env);
    assert.equal(result.status, 0, `issue step failed: ${result.stderr}`);
    const calls = readFileSync(join(box, "gh.log"), "utf8")
      .split("\u0001")
      .filter(Boolean)
      .map((call) => call.split("\0").slice(0, -1));
    const created = calls.filter((c) => c[0] === "issue" && c[1] === "create");
    assert.equal(created.length, 1, "expected one issue to be filed");
    const option = (name) => {
      const at = created[0].indexOf(name);
      return at < 0 ? undefined : created[0][at + 1];
    };
    const bodyFile = option("--body-file");
    return { title: option("--title"), body: bodyFile ? readFileSync(resolve(box, bodyFile), "utf8") : option("--body") };
  });
}

test("a secret-scan failure with a passing dependency audit files no dependency issue", () => {
  const issue = fileIssue({ secrets: failed({ result: "matches" }) });
  assert.doesNotMatch(issue.title, /dependenc/i);
  assert.match(issue.title, /secret scan found matches/);
  assert.match(issue.body, /^- Dependency audit: passed$/m);
  assert.match(issue.body, /^- Secret scan of git history: FAILED: reported matches/m);
});

test("dependency advisories are named, and the secret scan reads as passed", () => {
  const issue = fileIssue({ audit: failed({ code: "1" }) });
  assert.match(issue.title, /dependency audit found advisories/);
  assert.doesNotMatch(issue.title, /secret/i);
  assert.match(issue.body, /^- Dependency audit: FAILED: found high or critical advisories$/m);
  assert.match(issue.body, /^- Secret scan of git history: passed$/m);
});

test("a dependency audit that could not run is reported as neither findings nor clean", () => {
  for (const [code, shown] of [["2", "2"], ["", "unknown"]]) {
    const issue = fileIssue({ audit: failed({ code }) });
    assert.match(issue.title, /dependency audit could not run/);
    assert.doesNotMatch(issue.title, /found/);
    assert.ok(issue.body.includes(`- Dependency audit: FAILED: could not run (exit ${shown}). Not a clean result`), issue.body);
  }
});

test("two failed checks are both named", () => {
  const issue = fileIssue({ audit: failed({ code: "1" }), secrets: failed({ result: "matches" }) });
  assert.match(issue.title, /dependency audit found advisories; secret scan found matches/);
});

test("every other failure names its own step, and nothing that did not run reads as passed", () => {
  const notRun = /did not run \(not a clean result\)$/;
  const cases = [
    {
      results: { install: failed(), bootstrap: skipped(), audit: skipped() },
      title: /: dependency install failed \d/,
      lines: { "Dependency audit": notRun, "Release bootstrap guard": notRun },
    },
    {
      results: { bootstrap: failed(), audit: skipped() },
      title: /: release bootstrap guard failed \d/,
      lines: { "Dependency audit": notRun },
    },
    {
      results: { node: failed(), install: skipped(), bootstrap: skipped(), audit: skipped() },
      title: /: Node setup failed \d/,
      lines: { "Dependency install": notRun, "Dependency audit": notRun },
    },
    {
      results: { checkout: failed(), node: skipped(), install: skipped(), bootstrap: skipped(), audit: skipped(), secrets: skipped() },
      title: /: checkout failed \d/,
      lines: { "Dependency audit": notRun, "Secret scan of git history": notRun },
    },
    {
      results: { secrets: failed() },
      title: /: secret scan could not complete \d/,
      lines: { "Secret scan of git history": /^FAILED: could not complete\. Not a clean result$/ },
    },
    {
      results: { secrets: failed({ result: "incomplete" }) },
      title: /: secret scan could not complete \d/,
      lines: { "Secret scan of git history": /Not a clean result$/ },
    },
    {
      results: { secrets: failed({ result: "matches-incomplete" }) },
      title: /: secret scan found matches and did not finish \d/,
      lines: { "Secret scan of git history": /^FAILED: reported matches and did not finish/ },
    },
    { results: {}, title: /: failed outside the named checks \d/, lines: {} },
  ];
  for (const { results, title, lines } of cases) {
    const issue = fileIssue(results);
    assert.match(issue.title, title);
    assert.doesNotMatch(issue.title, /findings|advisories/);
    for (const [check, expected] of Object.entries(lines)) {
      const line = issue.body.split("\n").find((l) => l.startsWith(`- ${check}: `));
      assert.ok(line, `no line for ${check} in:\n${issue.body}`);
      assert.match(line.slice(`- ${check}: `.length), expected);
    }
  }
});

test("the issue links the run and copies no scanner or audit output", () => {
  const issue = fileIssue({ secrets: failed({ result: "matches" }) });
  assert.ok(issue.body.includes(RUN_URL), issue.body);
  assert.doesNotMatch(issueStep().run, /\.log\b|\bcat\b|\btail\b|\bhead\b/);
});

test("the issue step runs on failure and reads only step ids that exist", () => {
  const step = issueStep();
  assert.equal(step.if, "failure()");
  const ids = new Set(steps().map((s) => s.id).filter(Boolean));
  const read = Object.values(step.env).flatMap((v) => [...v.matchAll(/steps\.([\w-]+)\./g)].map((m) => m[1]));
  assert.deepEqual([...new Set(read)].sort(), ["audit", "bootstrap", "checkout", "install", "node", "secrets"]);
  for (const id of read) assert.ok(ids.has(id), `no step has id ${id}`);
});

test("the secret scan still runs when an earlier check failed", () => {
  assert.equal(stepNamed(/secrets/).if, "${{ !cancelled() && steps.checkout.outcome == 'success' }}");
});

test("the audit step records its exit code and still fails with it", () => {
  const script = stepNamed(/^Audit production dependency closure$/).run;
  for (const code of [0, 1, 2]) {
    sandbox((box) => {
      stub(box, "npm", `exit ${code}`);
      const result = runScript(box, script);
      assert.equal(result.status, code);
      assert.equal(readFileSync(join(box, "output"), "utf8"), `code=${code}\n`);
    });
  }
});

/** Run the real scan step with stand-ins for the download, the checksum, the unpack and the scanner. */
function runScan({ log = "", code = 0, download = 0, checksum = 0, broken = {}, slowChecksumInput = false }) {
  // The step writes under /tmp. Run it against ./tmp inside the sandbox: a
  // relative path stays valid unquoted whatever the sandbox's own path holds.
  let script = stepNamed(/secrets/).run.replaceAll("/tmp", "./tmp");
  if (slowChecksumInput) {
    const piped = /^(echo .*?) \| sha256sum /m;
    assert.match(script, piped, "the checksum line is no longer a pipe from echo");
    script = script.replace(piped, "{ sleep 0.3; $1; } | sha256sum ");
  }
  return sandbox((box) => {
    writeFileSync(join(box, "scanner.log"), log);
    stub(box, "curl", `exit ${download}`);
    // Like the real tool, read the piped checksum line before exiting. A
    // stand-in that exits first can kill the writer, and `pipefail` then stops
    // the step with no result (seen once on a GitHub runner).
    stub(box, "sha256sum", `/bin/cat >/dev/null\nexit ${checksum}`);
    stub(
      box,
      "tar",
      [
        'while [ "$#" -gt 0 ]; do [ "$1" = -C ] && dest="$2"; shift; done',
        '[ "$dest" = ./tmp ] || { echo "refusing to unpack outside the sandbox" >&2; exit 9; }',
        `printf '%s\\n' '#!/bin/sh' 'echo "$@" > args' '/bin/cat scanner.log >&2' 'exit ${code}' > "$dest/gitleaks"`,
        'chmod +x "$dest/gitleaks"',
      ].join("\n"),
    );
    for (const [tool, body] of Object.entries(broken)) stub(box, tool, `: > ran-${tool}\n${body}`);
    const result = runScript(box, script);
    const args = existsSync(join(box, "args")) ? readFileSync(join(box, "args"), "utf8") : "";
    const ran = Object.keys(broken).filter((tool) => existsSync(join(box, `ran-${tool}`)));
    const why = `exit ${result.status}\n${result.stderr}`;
    return { status: result.status, output: readFileSync(join(box, "output"), "utf8"), args, ran, why };
  });
}

const CLEAN = "10:00AM INF 5000 commits scanned.\n10:00AM INF no leaks found\n";
const LEAKS = "10:00AM INF 5000 commits scanned.\n10:00AM WRN leaks found: 3\n";
// Measured with gitleaks 8.30.1 on a clone with a missing object: three commits
// read, exit code 0, "no leaks found".
const BROKEN_GIT = '10:00AM ERR [git] fatal: unable to read 0000\n10:00AM ERR error="stderr is not empty"\n10:00AM INF 3 commits scanned.\n10:00AM INF no leaks found\n';

test("the secret scan reads as clean only when it finished and found nothing", () => {
  const cases = [
    ["finished, nothing found", { log: CLEAN, code: 0 }, "clean"],
    ["finished with matches", { log: LEAKS, code: 42 }, "matches"],
    ["git failed but the scanner exited 0", { log: BROKEN_GIT, code: 0 }, "incomplete"],
    ["matches, then git failed", { log: BROKEN_GIT + LEAKS, code: 42 }, "matches-incomplete"],
    ["scanner could not start", { log: "10:00AM FTL unable to load config\n", code: 1 }, "incomplete"],
    ["partial scan", { log: "10:00AM WRN partial scan completed in 1s\n10:00AM WRN no leaks found in partial scan\n", code: 1 }, "incomplete"],
    ["exit 0 with no summary", { log: "", code: 0 }, "incomplete"],
    ["unexpected exit code", { log: CLEAN, code: 126 }, "incomplete"],
  ];
  for (const [name, input, expected] of cases) {
    const run = runScan(input);
    assert.equal(run.output, `result=${expected}\n`, `${name}: ${run.why}`);
    assert.equal(run.status === 0, expected === "clean", `${name}: ${run.why}`);
    assert.match(run.args, /^git --config \.gitleaks\.toml --redact .*--exit-code 42/, name);
    assert.doesNotMatch(run.args, /(^|\s)(-v|--verbose)(\s|$)/, name);
  }
});

test("the scan result does not depend on how fast the checksum line is written", () => {
  const run = runScan({ log: CLEAN, code: 0, slowChecksumInput: true });
  assert.equal(run.output, "result=clean\n", run.why);
  assert.equal(run.status, 0, run.why);
});

test("a command that fails while the scan output is copied or read cannot leave a clean result", () => {
  /** A search that cannot run for lines holding `text`; every other search works. */
  const unsearchable = (text) => `case "$*" in *"${text}"*) exit 2 ;; esac\nexec /usr/bin/grep "$@"`;
  const faults = [
    // Copies the whole output, then reports failure.
    ["copy", "tee", '/usr/bin/tee "$@"\nexit 1'],
    ["error-line search", "grep", unsearchable("partial scan")],
    ["summary-line search", "grep", unsearchable("no leaks found")],
    ["log read", "cat", "exit 1"],
  ];
  const reached = [];
  for (const [name, tool, body] of faults) {
    const run = runScan({ log: CLEAN, code: 0, broken: { [tool]: body } });
    if (!run.ran.includes(tool)) continue; // the step does not use this command
    reached.push(name);
    assert.notEqual(run.status, 0, `${name} failed and the step passed`);
    assert.doesNotMatch(run.output, /^result=clean$/m, `${name} failed and the scan read as clean`);
  }
  // Positive control: the stand-ins really were in the step's path.
  assert.deepEqual(reached, ["error-line search", "summary-line search", "log read"]);
});

test("scratch files are made under the temporary folder the runner assigns", () => {
  sandbox((box) => assert.equal(dirname(box), tmpdir()));
});

test("a scan that never started leaves no result, so it cannot read as clean", () => {
  for (const input of [{ download: 22 }, { checksum: 1 }]) {
    const run = runScan({ log: CLEAN, ...input });
    assert.notEqual(run.status, 0);
    assert.equal(run.output, "");
    assert.equal(run.args, "", "the scanner must not run after a failed download or checksum");
  }
});
