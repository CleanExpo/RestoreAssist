/**
 * RA-7968 - every client that can be refused because a job is finished is on
 * the register, as handled or as unchanged with a reason.
 *
 * Limit: an address built with no recognisable route text is not seen.
 */
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import registry from "@/config/evidence-client-callers.json";
import { clientProblems, handledIds } from "../../scripts/ci/check-finished-job-clients.mjs";

const ROOTS = ["app", "components", "lib", "hooks"];
type Caller = { handled?: string[]; unchanged?: string };
const callers = registry.callers as Record<string, Caller>;

const patterns = [
  ...registry.routes.map(({ match }) =>
    match
      .replaceAll("<seg>", "(?:\\$\\{[^}]*\\}|[^/`'\"\\s]+)")
      .replaceAll("<end>", "(?=/?[`'\"?]|\\$\\{)"),
  ),
  `(?:from|import\\()\\s*["'][^"']*/(?:${registry.senders.join("|")})["']`,
].map((source) => new RegExp(source));

const calls = (source: string) => {
  const code = source.replace(/^\s*(?:\/\/|\/?\*).*$/gm, "");
  return patterns.some((pattern) => pattern.test(code));
};

function sources(): Map<string, string> {
  const found = new Map<string, string>();
  for (const root of ROOTS) {
    for (const entry of readdirSync(root, { recursive: true, withFileTypes: true })) {
      const file = path.join(entry.parentPath, entry.name).split(path.sep).join("/");
      if (!entry.isFile() || !/\.tsx?$/.test(file)) continue;
      if (file.startsWith("app/api/") || /__tests__\/|\.test\.tsx?$/.test(file)) continue;
      found.set(file, readFileSync(file, "utf8"));
    }
  }
  return found;
}

function registerProblems(files: Map<string, string>, listed: Record<string, Caller>) {
  const problems: string[] = [];
  for (const [file, source] of files) {
    if (calls(source) && !listed[file]) problems.push(`not registered: ${file}`);
  }
  for (const [file, caller] of Object.entries(listed)) {
    if (!calls(files.get(file) ?? "")) problems.push(`no longer a caller: ${file}`);
    if (!caller.handled?.length === !caller.unchanged?.trim()) {
      problems.push(`needs client ids or a reason: ${file}`);
    }
  }
  return problems;
}

describe("RA-7968 finished-job caller register", () => {
  const files = sources();

  it("lists every caller and nothing else", () => {
    expect(files.size).toBeGreaterThan(1000);
    expect(registerProblems(files, callers)).toEqual([]);
  });

  it.each([
    ["a direct call", "fetch(`/api/inspections/${id}/moisture`, { method: 'POST' })"],
    ["an address with a query", "fetch(`/api/inspections/${job.id}/photos?x=1`)"],
    ["an address with a closing slash", "fetch(`/api/inspections/${id}/moisture/`)"],
    ["an encoded id", "fetch(`/api/inspections/${encodeURIComponent(id)}/evidence`)"],
    ["a table of routes", 'const TYPES = [{ route: "mould-remediation" }];'],
    ["a shared sender", 'import { queueEvidenceUpload } from "@/lib/evidence-upload-queue";'],
    ["a sender loaded later", 'await import("@/lib/nir-sync-queue")'],
  ])("catches an unlisted file that uses %s", (_name, source) => {
    const planted = new Map(files).set("components/New.tsx", source);
    expect(registerProblems(planted, callers)).toEqual(["not registered: components/New.tsx"]);
  });

  it("ignores a route named only in a comment", () => {
    const planted = new Map(files).set("components/New.tsx", " * `/api/inspections/x/moisture`\n");
    expect(registerProblems(planted, callers)).toEqual([]);
  });

  it("ignores an edit to one existing reading", () => {
    const source = "fetch(`/api/inspections/${id}/moisture/${readingId}`, { method: 'PATCH' })";
    const planted = new Map(files).set("components/New.tsx", source);
    expect(registerProblems(planted, callers)).toEqual([]);
  });

  it("catches a listing whose file has gone or stopped calling", () => {
    expect(registerProblems(files, { ...callers, "lib/gone.ts": { unchanged: "x" } })).toEqual([
      "no longer a caller: lib/gone.ts",
    ]);
  });

  it("catches a listing with neither ids nor a reason", () => {
    const file = "components/Tier3Questions.tsx";
    expect(registerProblems(files, { ...callers, [file]: {} })).toEqual([
      `needs client ids or a reason: ${file}`,
    ]);
  });
});

/** The text of every call to a function, brackets matched. */
function callsTo(name: string, source: string): string[] {
  const found: string[] = [];
  for (const match of source.matchAll(new RegExp(`(?<!function )\\b${name}\\(`, "g"))) {
    let depth = 1;
    let at = match.index + match[0].length;
    while (depth > 0 && at < source.length) {
      if (source[at] === "(") depth++;
      if (source[at] === ")") depth--;
      at++;
    }
    found.push(source.slice(match.index, at));
  }
  return found;
}
const QUEUES = ["queueWrite", "queueEvidenceUpload", "enqueueSketchSave"];
const isScreen = (file: string) => /^(app|components)\//.test(file);
const queueCalls = (source: string) => QUEUES.flatMap((name) => callsTo(name, source));
const screenProblems = (files: Map<string, string>) =>
  [...files]
    .filter(([file]) => isScreen(file))
    .flatMap(([file, source]) => [
      ...queueCalls(source)
        .filter((call) => !/\bcapturedBy\b/.test(call))
        .map(() => `queues without the capturer: ${file}`),
      ...(/=== (?:423|FINISHED_JOB_STATUS)\b/.test(source)
        ? [`compares the status itself: ${file}`]
        : []),
    ]);

describe("RA-7968 screens and the queues", () => {
  const files = sources();

  it("names the capturer on every queue call and never tests the status itself", () => {
    const calls = [...files].filter(([file]) => isScreen(file)).flatMap(([, text]) => queueCalls(text));
    expect(calls.length).toBeGreaterThanOrEqual(8);
    expect(screenProblems(files)).toEqual([]);
  });

  it.each([
    ["await queueWrite({ id, payload: fix(value) });", "queues without the capturer"],
    ["if (entry.rejectedStatus === FINISHED_JOB_STATUS) hold();", "compares the status itself"],
    ["if (res.status === 423) hold();", "compares the status itself"],
  ])("catches %s", (source, problem) => {
    const planted = new Map(files).set("components/New.tsx", source);
    expect(screenProblems(planted)).toEqual([`${problem}: components/New.tsx`]);
  });
});

describe("RA-7968 client checker", () => {
  const ids = handledIds(registry) as string[];
  const report = (change: (tests: Array<{ title: string; status: string }>) => void = () => {}) => {
    const assertionResults = ids.map((id) => ({ title: `[${id}] works`, status: "passed" }));
    change(assertionResults);
    return { success: true, testResults: [{ name: "a.test.ts", status: "passed", assertionResults }] };
  };

  it("passes when every client has a passing test", () => {
    expect(clientProblems(ids, registry, report())).toEqual([]);
  });

  it.each(["skipped", "todo", "failed"])("fails on a %s test", (status) => {
    const changed = report((tests) => tests.push({ title: "extra", status }));
    expect(clientProblems(ids, registry, changed)).toEqual([`${status}: extra`]);
  });

  it("fails on a client with no test, one left out and one unknown", () => {
    const missing = report((tests) => tests.shift());
    expect(clientProblems(ids, registry, missing)).toEqual([`no passing test: ${ids[0]}`]);
    expect(clientProblems(ids.slice(1), registry, report())).toEqual([`not asked for: ${ids[0]}`]);
    expect(clientProblems([...ids, "made-up"], registry, report())).toEqual([
      "not in the register: made-up",
      "no passing test: made-up",
    ]);
  });

  it("fails when a test file could not run", () => {
    const broken = report();
    broken.success = false;
    broken.testResults[0].status = "failed";
    expect(clientProblems(ids, registry, broken)).toEqual([
      "the test run did not succeed",
      "failed: a.test.ts",
    ]);
  });
});
