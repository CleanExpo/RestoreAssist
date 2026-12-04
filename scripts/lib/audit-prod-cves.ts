/**
 * Production dependency CVE gate.
 *
 * Replaces the classic quick-audit command, whose npm "quick audit"
 * endpoint (/-/npm/v1/security/audits) npm permanently retired — it now
 * returns HTTP 410 and fails every CI run regardless of the actual CVE state.
 *
 * This queries the still-supported **bulk advisory endpoint** instead, keeping
 * the original gate's exact semantics:
 *   - PROD dependency closure only (the npm lockfile's non-dev packages)
 *   - HIGH + CRITICAL severity only (matching `--audit-level=high`)
 *   - honours the `package.json` `auditConfig.ignoreGhsas` suppressions
 *
 * Two modes (RA-8830):
 *   - full (default): fail on ANY un-ignored high/critical advisory in the
 *     prod closure. Used on main, on schedules and on release paths.
 *   - pr (`--mode=pr --base-lockfile=<main's package-lock.json>`): print every
 *     advisory as a warning, but fail only on advisories the PR newly adds
 *     compared with the base lockfile. A new advisory published against code
 *     already on main therefore no longer turns every open PR red; the
 *     scheduled main audit owns those, on a clock.
 *
 * Exit codes: 0 pass, 1 findings, 2 could not check (endpoint error, bad
 * data, missing or unreadable baseline). 1 and 2 both fail the gate: an audit
 * that could not run is never a pass.
 */

import { appendFileSync, readFileSync } from "node:fs";

const BULK_ENDPOINT =
  "https://registry.npmjs.org/-/npm/v1/security/advisories/bulk";
const REQUEST_TIMEOUT_MS = 60_000;
const BLOCKING_SEVERITIES = new Set(["high", "critical"]);

export const EXIT_PASS = 0;
export const EXIT_FINDINGS = 1;
export const EXIT_COULD_NOT_CHECK = 2;

export interface BulkAdvisory {
  severity: string;
  title: string;
  url: string;
  vulnerable_versions: string;
}

export interface Finding {
  name: string;
  ghsa: string | null;
  adv: BulkAdvisory;
}

/** One installed production package: where it lives, what it really is. */
export interface LockInstall {
  path: string;
  name: string;
  version: string;
}

/** A finding pinned to the install it was found on. */
export interface InstallFinding extends Finding {
  path: string;
  version: string;
  /** Identity for baseline comparison: package, version and advisory. */
  key: string;
}

export type BulkResponse = Record<string, BulkAdvisory[]>;
/** One request to the advisory endpoint. Tests pass a fake. */
export type AdvisoryLookup = (
  query: Record<string, string[]>,
) => Promise<BulkResponse>;

type DepTree = Record<string, { version?: string; dependencies?: DepTree }>;
type LockPackage = {
  name?: string;
  version?: string;
  dev?: boolean;
  link?: boolean;
};
type Lockfile = { packages?: Record<string, LockPackage> };

function readIgnoredGhsas(): Set<string> {
  const pkg = JSON.parse(readFileSync("package.json", "utf8"));
  return new Set<string>(pkg?.auditConfig?.ignoreGhsas ?? []);
}

/** Installed PROD dependency closure as { packageName: [versions] }. */
export function collectProdDependenciesFromTree(
  project: { dependencies?: DepTree },
): Record<string, string[]> {
  const collected = new Map<string, Set<string>>();

  const walk = (deps?: DepTree) => {
    if (!deps) return;
    for (const [name, node] of Object.entries(deps)) {
      if (node.version) {
        if (!collected.has(name)) collected.set(name, new Set());
        collected.get(name)!.add(node.version);
      }
      walk(node.dependencies);
    }
  };
  walk(project.dependencies);

  return Object.fromEntries(
    [...collected].map(([name, versions]) => [name, [...versions]]),
  );
}

function packageNameFromLockPath(path: string): string | null {
  const marker = "node_modules/";
  const markerIndex = path.lastIndexOf(marker);
  if (markerIndex < 0) return null;
  const name = path.slice(markerIndex + marker.length);
  return name && (!name.startsWith("@") || name.includes("/")) ? name : null;
}

/**
 * Every production install a lockfile v2/v3 resolves, with the REAL package
 * name. An npm alias is locked under the alias path with the real name in the
 * entry's `name` field; reading the name from the path alone would submit the
 * alias and hide the real package from the advisory lookup.
 */
export function listProdInstalls(lockfile: Lockfile): LockInstall[] {
  // The one place a lockfile's shape is judged (head and base both pass here).
  // An array or a non-object entry would otherwise read as "nothing installed".
  const packages: unknown = lockfile?.packages;
  if (!packages) {
    throw new Error("package-lock.json has no packages map");
  }
  if (typeof packages !== "object" || Array.isArray(packages)) {
    throw new Error("package-lock.json packages map is not an object map");
  }
  const installs: LockInstall[] = [];
  for (const [path, metadata] of Object.entries(
    packages as Record<string, unknown>,
  )) {
    if (!metadata || typeof metadata !== "object" || Array.isArray(metadata)) {
      throw new Error(`package-lock.json entry "${path}" is not an object`);
    }
    // The empty path is the project itself, not a dependency.
    if (path === "") continue;
    const entry = metadata as LockPackage;
    if (entry.dev === true || !entry.version) continue;
    const name =
      typeof entry.name === "string" && entry.name
        ? entry.name
        : packageNameFromLockPath(path);
    if (!name) continue;
    installs.push({ path, name, version: entry.version });
  }
  return installs;
}

/** { packageName: [distinct versions] } for a set of installs. */
export function depsFromInstalls(
  installs: readonly LockInstall[],
): Record<string, string[]> {
  const collected = new Map<string, Set<string>>();
  for (const { name, version } of installs) {
    if (!collected.has(name)) collected.set(name, new Set());
    collected.get(name)!.add(version);
  }
  return Object.fromEntries(
    [...collected].map(([name, versions]) => [name, [...versions]]),
  );
}

/** Exact production versions npm ci resolves from a lockfile v2/v3. */
export function collectProdDependenciesFromLockfile(
  lockfile: Lockfile,
): Record<string, string[]> {
  return depsFromInstalls(listProdInstalls(lockfile));
}

export function ghsaFromUrl(url: string): string | null {
  const match = /GHSA-[0-9a-z]{4}-[0-9a-z]{4}-[0-9a-z]{4}/i.exec(url ?? "");
  return match ? match[0] : null;
}

/**
 * Pure selection: from the bulk endpoint's response, keep only HIGH/CRITICAL
 * advisories whose GHSA is not in the ignore list. Exported for testing so the
 * gate's biting behaviour is provable without a network call.
 */
export function selectBlockingFindings(
  advisories: Record<string, BulkAdvisory[]>,
  ignoredGhsas: Set<string>,
): Finding[] {
  const findings: Finding[] = [];
  for (const [name, list] of Object.entries(advisories)) {
    for (const adv of list) {
      if (!BLOCKING_SEVERITIES.has(adv.severity)) continue;
      const ghsa = ghsaFromUrl(adv.url);
      if (ghsa && ignoredGhsas.has(ghsa)) continue;
      findings.push({ name, ghsa, adv });
    }
  }
  return findings;
}

/**
 * Validate an endpoint answer. npm answers `{}` both for "nothing wrong" and
 * for names it does not know, so the one thing we can check is that what did
 * come back has the shape the gate reads. A drifted shape would otherwise make
 * the gate pass everything.
 */
export function parseBulkResponse(raw: unknown): BulkResponse {
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) {
    throw new Error("advisory endpoint answered with something other than an object");
  }
  const out: BulkResponse = {};
  for (const [name, list] of Object.entries(raw as Record<string, unknown>)) {
    if (!Array.isArray(list)) {
      throw new Error(`advisory list for ${name} is not an array`);
    }
    out[name] = list.map((item) => {
      const adv = item as Partial<BulkAdvisory> | null;
      if (
        !adv ||
        typeof adv !== "object" ||
        typeof adv.severity !== "string" ||
        typeof adv.url !== "string"
      ) {
        throw new Error(`advisory entry for ${name} lacks severity or url`);
      }
      return {
        severity: adv.severity,
        url: adv.url,
        title: typeof adv.title === "string" ? adv.title : "",
        vulnerable_versions:
          typeof adv.vulnerable_versions === "string"
            ? adv.vulnerable_versions
            : "",
      };
    });
  }
  return out;
}

const versionKey = (name: string, version: string) => `${name}@${version}`;

/**
 * The one way to ask the endpoint. Every request, first or per-version, goes
 * through here, so an answer about a package that was not asked about (even
 * with an empty list) is "could not check" on every path, not only the first.
 */
async function askChecked(
  lookup: AdvisoryLookup,
  query: Record<string, string[]>,
): Promise<BulkResponse> {
  const answer = parseBulkResponse(await lookup(query));
  for (const name of Object.keys(answer)) {
    if (!Object.prototype.hasOwnProperty.call(query, name)) {
      throw new Error(
        `advisory endpoint answered for a package not asked about: ${name}`,
      );
    }
  }
  return answer;
}

/**
 * Ask the endpoint once for every package, then attribute each advisory to the
 * exact version it applies to. The endpoint says which package is affected,
 * not which of several submitted versions, so a flagged package that is
 * installed at more than one version is asked about again one version at a
 * time. The base and head of a comparison share ONE first answer, so the same
 * package can never be judged on two different reads of a moving list.
 */
export async function attributeAdvisories(
  deps: Record<string, string[]>,
  lookup: AdvisoryLookup,
): Promise<Map<string, BulkAdvisory[]>> {
  const attributed = new Map<string, BulkAdvisory[]>();
  const first = await askChecked(lookup, deps);
  for (const [name, advisories] of Object.entries(first)) {
    if (advisories.length === 0) continue;
    const versions = deps[name];
    if (versions.length === 1) {
      attributed.set(versionKey(name, versions[0]), advisories);
      continue;
    }
    let found = 0;
    for (const version of versions) {
      const single = await askChecked(lookup, { [name]: [version] });
      const list = single[name];
      if (list && list.length > 0) {
        attributed.set(versionKey(name, version), list);
        found += 1;
      }
    }
    if (found === 0) {
      // Flagged in the first answer, yet no single version reproduces it: the
      // list moved between requests. That is "could not check", never "clean".
      throw new Error(
        `advisory answers disagree for ${name}: flagged for ${versions.join(", ")} together, but for no single version`,
      );
    }
  }
  return attributed;
}

/** Blocking findings for each install, in install order. */
export function findingsForInstalls(
  installs: readonly LockInstall[],
  attributed: Map<string, BulkAdvisory[]>,
  ignoredGhsas: Set<string>,
): InstallFinding[] {
  const out: InstallFinding[] = [];
  for (const install of installs) {
    const advisories = attributed.get(versionKey(install.name, install.version));
    if (!advisories) continue;
    for (const f of selectBlockingFindings(
      { [install.name]: advisories },
      ignoredGhsas,
    )) {
      out.push({
        ...f,
        path: install.path,
        version: install.version,
        key: `${install.name}@${install.version}|${f.ghsa ?? f.adv.url}`,
      });
    }
  }
  return out;
}

/**
 * Split head findings into those the base already had and those it did not.
 * Matching is by package, version and advisory, counted per copy: a PR that
 * adds a second copy of a version main already ships has added a finding, and
 * a pure move of one copy to another path has not.
 */
export function diffFindings(
  head: readonly InstallFinding[],
  base: readonly InstallFinding[],
): { added: InstallFinding[]; inherited: InstallFinding[] } {
  const remaining = new Map<string, number>();
  for (const f of base) remaining.set(f.key, (remaining.get(f.key) ?? 0) + 1);
  const added: InstallFinding[] = [];
  const inherited: InstallFinding[] = [];
  for (const f of head) {
    const left = remaining.get(f.key) ?? 0;
    if (left > 0) {
      remaining.set(f.key, left - 1);
      inherited.push(f);
    } else {
      added.push(f);
    }
  }
  return { added, inherited };
}

/** Full audit: every blocking finding in one lockfile. */
export async function evaluateFull(args: {
  lockfile: Lockfile;
  ignoredGhsas: Set<string>;
  lookup: AdvisoryLookup;
}): Promise<{ installs: LockInstall[]; findings: InstallFinding[] }> {
  const installs = listProdInstalls(args.lockfile);
  const attributed = await attributeAdvisories(depsFromInstalls(installs), args.lookup);
  return {
    installs,
    findings: findingsForInstalls(installs, attributed, args.ignoredGhsas),
  };
}

/** PR audit: head findings split against the base, from ONE advisory answer. */
export async function evaluatePr(args: {
  headLockfile: Lockfile;
  baseLockfile: Lockfile;
  ignoredGhsas: Set<string>;
  lookup: AdvisoryLookup;
}): Promise<{
  installs: LockInstall[];
  added: InstallFinding[];
  inherited: InstallFinding[];
}> {
  const headInstalls = listProdInstalls(args.headLockfile);
  const baseInstalls = listProdInstalls(args.baseLockfile);
  const attributed = await attributeAdvisories(
    depsFromInstalls([...headInstalls, ...baseInstalls]),
    args.lookup,
  );
  const head = findingsForInstalls(headInstalls, attributed, args.ignoredGhsas);
  const base = findingsForInstalls(baseInstalls, attributed, args.ignoredGhsas);
  return { installs: headInstalls, ...diffFindings(head, base) };
}

export interface CliOptions {
  mode: "full" | "pr";
  lockfile: string;
  baseLockfile: string | null;
}

/** Parse CLI flags. Anything unexpected throws, so a typo can never loosen the gate. */
export function parseArgs(argv: readonly string[]): CliOptions {
  const options: CliOptions = {
    mode: "full",
    lockfile: "package-lock.json",
    baseLockfile: null,
  };
  for (const arg of argv) {
    const eq = arg.indexOf("=");
    const flag = eq < 0 ? arg : arg.slice(0, eq);
    const value = eq < 0 ? "" : arg.slice(eq + 1);
    if (!value) throw new Error(`argument needs a value: ${arg}`);
    if (flag === "--mode") {
      if (value !== "full" && value !== "pr") {
        throw new Error(`unknown mode: ${value}`);
      }
      options.mode = value;
    } else if (flag === "--lockfile") {
      options.lockfile = value;
    } else if (flag === "--base-lockfile") {
      options.baseLockfile = value;
    } else {
      throw new Error(`unknown argument: ${arg}`);
    }
  }
  if (options.mode === "pr" && !options.baseLockfile) {
    throw new Error("--mode=pr needs --base-lockfile");
  }
  if (options.mode === "full" && options.baseLockfile) {
    throw new Error("--base-lockfile only applies with --mode=pr");
  }
  return options;
}

/**
 * The advisory endpoint, or a loopback stand-in for tests. Any other override
 * is refused, so an environment variable can never point the gate at a server
 * that says everything is fine.
 */
export function resolveEndpoint(override: string | undefined): string {
  if (!override) return BULK_ENDPOINT;
  const url = new URL(override);
  const loopback = ["127.0.0.1", "localhost", "[::1]"];
  if (url.protocol !== "http:" || !loopback.includes(url.hostname)) {
    throw new Error(
      "AUDIT_PROD_BULK_ENDPOINT may only point at a loopback http address",
    );
  }
  return override;
}

function makeLookup(endpoint: string): AdvisoryLookup {
  return async (query) => {
    const res = await fetch(endpoint, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(query),
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
    if (!res.ok) {
      // Fail closed: a broken or unavailable endpoint must not pass silently.
      throw new Error(`bulk advisory endpoint returned HTTP ${res.status}`);
    }
    return parseBulkResponse(await res.json());
  };
}

function readLockfile(path: string): Lockfile {
  return JSON.parse(readFileSync(path, "utf8")) as Lockfile;
}

const describeFinding = (f: InstallFinding) =>
  `${f.name}@${f.version}  [${f.adv.severity}]  ${f.adv.title}  ${f.ghsa ?? f.adv.url}  ` +
  `(vulnerable: ${f.adv.vulnerable_versions})  at ${f.path}`;

function writeSummary(markdown: string): void {
  const file = process.env.GITHUB_STEP_SUMMARY;
  if (!file) return;
  try {
    appendFileSync(file, `${markdown}\n`);
  } catch (error) {
    console.error(`[audit:prod] could not write the step summary: ${error}`);
  }
}

function summaryTable(rows: readonly InstallFinding[]): string {
  return [
    "| Package | Severity | Advisory | Path |",
    "| --- | --- | --- | --- |",
    ...rows.map(
      (f) =>
        `| ${f.name}@${f.version} | ${f.adv.severity} | ${f.ghsa ?? f.adv.url} | ${f.path} |`,
    ),
  ].join("\n");
}

async function runFull(options: CliOptions, ignored: Set<string>): Promise<number> {
  const lookup = makeLookup(resolveEndpoint(process.env.AUDIT_PROD_BULK_ENDPOINT));
  const { installs, findings } = await evaluateFull({
    lockfile: readLockfile(options.lockfile),
    ignoredGhsas: ignored,
    lookup,
  });
  const packageCount = Object.keys(depsFromInstalls(installs)).length;

  if (findings.length === 0) {
    console.log(
      `[audit:prod] ✓ no un-ignored high/critical advisories across ${packageCount} prod packages`,
    );
    return EXIT_PASS;
  }

  console.error(
    `[audit:prod] ✗ ${findings.length} high/critical advisory(ies) in prod dependencies:`,
  );
  for (const f of findings) console.error(`  ${describeFinding(f)}`);
  console.error(
    "\nFix: upgrade the dependency, or add a justified GHSA to package.json " +
      "auditConfig.ignoreGhsas.",
  );
  writeSummary(
    `### Dependency audit: ${findings.length} high/critical advisory(ies)\n\n${summaryTable(findings)}`,
  );
  return EXIT_FINDINGS;
}

async function runPr(options: CliOptions, ignored: Set<string>): Promise<number> {
  const lookup = makeLookup(resolveEndpoint(process.env.AUDIT_PROD_BULK_ENDPOINT));
  const { installs, added, inherited } = await evaluatePr({
    headLockfile: readLockfile(options.lockfile),
    baseLockfile: readLockfile(options.baseLockfile as string),
    ignoredGhsas: ignored,
    lookup,
  });
  const packageCount = Object.keys(depsFromInstalls(installs)).length;

  if (inherited.length > 0) {
    console.warn(
      `::warning title=Dependency audit::${inherited.length} high/critical advisory(ies) already on the base branch (not added by this PR)`,
    );
    console.warn(
      `[audit:prod] WARNING: ${inherited.length} high/critical advisory(ies) are already present on the base branch and were not added by this PR.`,
    );
    console.warn(
      "[audit:prod] They do not fail this check. The daily main audit tracks them until they are fixed:",
    );
    for (const f of inherited) console.warn(`  ${describeFinding(f)}`);
    writeSummary(
      `### Dependency audit: warning\n\n${inherited.length} high/critical advisory(ies) are already on the base branch. This PR did not add them, so they do not fail this check.\n\n${summaryTable(inherited)}`,
    );
  }

  if (added.length === 0) {
    console.log(
      `[audit:prod] ✓ this PR adds no high/critical advisories across ${packageCount} prod packages`,
    );
    return EXIT_PASS;
  }

  console.error(
    `[audit:prod] ✗ this PR adds ${added.length} high/critical advisory(ies) to prod dependencies:`,
  );
  for (const f of added) console.error(`  ${describeFinding(f)}`);
  console.error(
    "\nFix: use a version without the advisory, or add a justified GHSA to " +
      "package.json auditConfig.ignoreGhsas.",
  );
  writeSummary(
    `### Dependency audit: this PR adds ${added.length} advisory(ies)\n\n${summaryTable(added)}`,
  );
  return EXIT_FINDINGS;
}

async function run(argv: readonly string[]): Promise<number> {
  const options = parseArgs(argv);
  const ignored = readIgnoredGhsas();
  return options.mode === "pr"
    ? runPr(options, ignored)
    : runFull(options, ignored);
}

/**
 * Run the CLI. Returns run()'s exit code, or EXIT_COULD_NOT_CHECK if it
 * throws; never exits the process.
 */
export async function main(
  argv: readonly string[] = process.argv.slice(2),
): Promise<number> {
  try {
    return await run(argv);
  } catch (error) {
    console.error("[audit:prod] failed:", error);
    console.error(
      "[audit:prod] The audit could not be completed (exit 2). That is a gate failure, never a pass.",
    );
    return EXIT_COULD_NOT_CHECK;
  }
}
