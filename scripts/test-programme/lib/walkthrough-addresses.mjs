// Library for scripts/test-programme/check-walkthrough-addresses.mjs. No side effects on import.
// Checks that the three-persona walkthrough never writes a persona address on a reserved domain.
//
// Why: the sign-up and invite routes refuse reserved domains (example.com, .test, .local, ...),
// so a walkthrough that types one fails at the first step and reports an app defect that is
// really test drift. Every persona address must come from walkthroughEmail() in recorder.ts,
// which is the one owner of the walkthrough address domain. In the specs, "@" is allowed only
// in the forms listed in ALLOWED_AT; any other "@" is a finding.
// Named limit: this is a text check. A string built without an "@" character in the source
// (String.fromCharCode(64), for example) is not seen. Review catches that, not this check.
//
// The CLI wrapper calls main(); tests import scan() and findReserved().
import { readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "..");
const FOLDER = "e2e/walkthrough";
const RECORDER = "e2e/walkthrough/recorder.ts";
// These three must exist. Every other spec in the folder is found and checked too.
const SPECS = ["e2e/walkthrough/owner.spec.ts", "e2e/walkthrough/technician.spec.ts", "e2e/walkthrough/client.spec.ts"];
const HELPER_DOMAIN = "walkthrough.restoreassist.app";

// An address part ends at whitespace, a quote, a backtick, a slash or a closing bracket.
const ADDR = "@[^\\s\"'`/<>)\\]]*";
const RESERVED = [
  // Domain names are not case-sensitive, so neither is the check.
  new RegExp(`${ADDR}\\bexample\\.(?:com|net|org)(?![\\w.-])`, "gi"),
  new RegExp(`${ADDR}\\.(?:test|invalid|example|local|localhost)(?![\\w.-])`, "gi"),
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
    if (line.toLowerCase().includes(`@${HELPER_DOMAIN}`)) out.push({ file, line: i + 1, match: line.trim(), kind: "copied-helper-domain" });
  });
  return out;
}

// Allow-list for "@" in a spec. A list of bad domains cannot see an address glued from pieces
// ("x@" + "example.com", `${a}@${b}`), so a spec may hold "@" only in these exact forms; every
// other "@" is a finding. Persona addresses come from walkthroughEmail() in recorder.ts.
const ALLOWED_AT = [
  /(^|\s|\})from\s+"@[a-z0-9-]+\/[a-z0-9-]+"/g, // a scoped package import, e.g. from "@playwright/test"
  /"e2e-tenant-b@restoreassist\.app"/g, // the seeded second-tenant account (sketch-e2e.yml), not a persona
];

/** Returns one finding per "@" in the text that is not one of the allow-listed forms. */
export function findUnlistedAt(text, file) {
  const out = [];
  text.split(/\r?\n/).forEach((line, i) => {
    let rest = line;
    for (const re of ALLOWED_AT) rest = rest.replace(re, (m) => m.replace(/@/g, ""));
    if (rest.includes("@")) out.push({ file, line: i + 1, match: line.trim(), kind: "unlisted-at-sign" });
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
  for (const spec of new Set([...SPECS, ...Object.keys(files).filter((f) => f.endsWith(".spec.ts"))])) {
    const text = files[spec];
    if (text === undefined) {
      findings.push({ file: spec, line: 0, match: "", kind: "spec-missing" });
      continue;
    }
    findings.push(...findReserved(text, spec), ...findCopiedDomain(text, spec), ...findUnlistedAt(text, spec));
  }
  return findings;
}

/** Every spec under the walkthrough folder. A missing folder lists nothing; scan() reports it. */
function foundSpecs(root) {
  try {
    return readdirSync(join(root, FOLDER), { recursive: true })
      .map((name) => `${FOLDER}/${String(name).replace(/\\/g, "/")}`)
      .filter((f) => f.endsWith(".spec.ts"));
  } catch {
    return [];
  }
}

export function readReal(root = ROOT) {
  const files = {};
  for (const f of new Set([RECORDER, ...SPECS, ...foundSpecs(root)])) {
    try {
      files[f] = readFileSync(join(root, f), "utf8");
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
  expect("address glued from two strings is refused", withSpec('const e = "x@" + "example.com";'), "unlisted-at-sign");
  expect("address built in a template is refused", withSpec("const e = `${local}@${domain}`;"), "unlisted-at-sign");
  expect("helper call is accepted", withSpec('const e = walkthroughEmail(`walkthrough-owner-${RUN}`);'), null);
  expect("real product domain is accepted", withSpec('const e = "e2e-tenant-b@restoreassist.app";'), null);
  expect("an @ in a comment is refused too: the allow-list has no exceptions by context", withSpec("// postgresql://u:p@localhost/db"), "unlisted-at-sign");

  const failed = results.filter((r) => !r.ok);
  console.log(JSON.stringify({ selfTest: true, baselineFindings: base.length, cases: results.length, failed: failed.length, results }, null, 2));
  return failed.length === 0 ? 0 : 1;
}

/** Runs the check (or --self-test) and returns the exit code. */
export function main(argv) {
  if (argv.includes("--self-test")) return selfTest();
  const files = readReal();
  const findings = scan(files);
  console.log(JSON.stringify({ files: Object.keys(files).length, findings: findings.length, details: findings }, null, 2));
  return findings.length === 0 ? 0 : 1;
}

