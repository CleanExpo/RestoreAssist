// Library for scripts/test-programme/check-walkthrough-addresses.mjs. No side effects on import.
// Checks that the three-persona walkthrough never writes a persona address on a reserved domain.
//
// Why: the sign-up and invite routes refuse reserved domains (example.com, .test, .local, ...),
// so a walkthrough that types one fails at the first step and reports an app defect that is
// really test drift. Every persona address must come from walkthroughEmail() in recorder.ts,
// which is the one owner of the walkthrough address domain.
//
// The CLI wrapper calls main(); tests import scan() and findReserved().
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "..");
const RECORDER = "e2e/walkthrough/recorder.ts";
const SPECS = ["e2e/walkthrough/owner.spec.ts", "e2e/walkthrough/technician.spec.ts", "e2e/walkthrough/client.spec.ts"];
const HELPER_DOMAIN = "walkthrough.restoreassist.app";

// An address part ends at whitespace, a quote, a backtick, a slash or a closing bracket.
const ADDR = "@[^\\s\"'`/<>)\\]]*";
const RESERVED = [
  new RegExp(`${ADDR}\\bexample\\.(?:com|net|org)(?![\\w.-])`, "g"),
  new RegExp(`${ADDR}\\.(?:test|invalid|example|local|localhost)(?![\\w.-])`, "g"),
];
const HELPER_EXPORT = /export\s+function\s+walkthroughEmail\s*\(\s*localPart\s*:\s*string\s*\)\s*:\s*string/;

/** Returns one finding per reserved address in the text. */
export function findReserved(text, file) {
  const out = [];
  const lines = text.split(/\r?\n/);
  lines.forEach((line, i) => {
    for (const re of RESERVED) {
      re.lastIndex = 0;
      for (const m of line.matchAll(re)) out.push({ file, line: i + 1, match: m[0], kind: "reserved-domain" });
    }
  });
  return out;
}

/** Returns findings when a spec spells the helper domain itself instead of calling the helper. */
export function findCopiedDomain(text, file) {
  const out = [];
  text.split(/\r?\n/).forEach((line, i) => {
    if (line.includes(`@${HELPER_DOMAIN}`)) out.push({ file, line: i + 1, match: line.trim(), kind: "copied-helper-domain" });
  });
  return out;
}

/** Scans a set of {file: text}; returns all findings. */
export function scan(files) {
  const findings = [];
  const recorder = files[RECORDER];
  if (recorder === undefined) findings.push({ file: RECORDER, line: 0, match: "", kind: "recorder-missing" });
  else {
    if (!HELPER_EXPORT.test(recorder)) findings.push({ file: RECORDER, line: 0, match: "", kind: "helper-missing" });
    if (!recorder.includes(`@${HELPER_DOMAIN}`)) findings.push({ file: RECORDER, line: 0, match: "", kind: "helper-domain-missing" });
    findings.push(...findReserved(recorder, RECORDER));
  }
  for (const spec of SPECS) {
    const text = files[spec];
    if (text === undefined) {
      findings.push({ file: spec, line: 0, match: "", kind: "spec-missing" });
      continue;
    }
    findings.push(...findReserved(text, spec), ...findCopiedDomain(text, spec));
  }
  return findings;
}

export function readReal() {
  const files = {};
  for (const f of [RECORDER, ...SPECS]) {
    try {
      files[f] = readFileSync(join(ROOT, f), "utf8");
    } catch {
      // Left undefined: scan() reports it as missing rather than as clean.
    }
  }
  return files;
}

export function selfTest() {
  const real = readReal();
  const base = scan(real);
  const results = [];
  const expect = (name, files, wantKind) => {
    const got = scan(files);
    const ok = wantKind === null ? got.length === 0 : got.some((f) => f.kind === wantKind);
    results.push({ name, ok, kinds: [...new Set(got.map((f) => f.kind))] });
  };
  const withSpec = (extra) => ({ ...real, [SPECS[0]]: `${real[SPECS[0]] ?? ""}\n${extra}\n` });

  expect("real files are clean (baseline)", real, null);
  expect("planted @example.com is refused", withSpec("const e = `walkthrough-owner-${RUN}@example.com`;"), "reserved-domain");
  expect("planted @example.org is refused", withSpec('const e = "a@sub.example.org";'), "reserved-domain");
  expect("planted @test.local is refused", withSpec('const e = "wt-tech-1@test.local";'), "reserved-domain");
  expect("planted .invalid is refused", withSpec("const e = 'x@foo.invalid';"), "reserved-domain");
  expect("planted .test is refused", withSpec("const e = `x@acme.test`;"), "reserved-domain");
  expect("copied helper domain in a spec is refused", withSpec(`const e = "x@${HELPER_DOMAIN}";`), "copied-helper-domain");
  expect("missing helper export is refused", { ...real, [RECORDER]: (real[RECORDER] ?? "").replace(HELPER_EXPORT, "function notTheHelper()") }, "helper-missing");
  expect("missing spec file is refused, not read as clean", Object.fromEntries(Object.entries(real).filter(([k]) => k !== SPECS[2])), "spec-missing");
  expect("helper call is accepted", withSpec('const e = walkthroughEmail(`walkthrough-owner-${RUN}`);'), null);
  expect("real product domain is accepted", withSpec('const e = "e2e-tenant-b@restoreassist.app";'), null);
  expect("non-address host text is accepted", withSpec("// postgresql://u:p@localhost/db?host=example.invalid"), null);

  const failed = results.filter((r) => !r.ok);
  console.log(JSON.stringify({ selfTest: true, baselineFindings: base.length, cases: results.length, failed: failed.length, results }, null, 2));
  return failed.length === 0 ? 0 : 1;
}

/** Runs the check (or --self-test) and returns the exit code. */
export function main(argv) {
  if (argv.includes("--self-test")) return selfTest();
  const findings = scan(readReal());
  console.log(JSON.stringify({ files: 1 + SPECS.length, findings: findings.length, details: findings }, null, 2));
  return findings.length === 0 ? 0 : 1;
}

