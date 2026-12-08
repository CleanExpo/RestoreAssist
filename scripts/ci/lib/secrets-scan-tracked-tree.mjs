// RA-9000 — run pr-checks.yml's "Secrets scan (working tree)" on this machine,
// before review. The local CI mirror cannot run that step (it downloads a Linux
// gitleaks), so a hit used to appear only on GitHub.
//
// The workflow stays the owner of the version and the arguments: they are read
// from it, not repeated here. The scan runs over an export of the tracked files
// (the git index), because `--no-git` ignores .gitignore and would otherwise
// scan local files GitHub never sees. Untracked and unstaged changes are not in
// the export.
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, sep } from "node:path";

const WORKFLOW = ".github/workflows/pr-checks.yml";

export function readScanFromWorkflow(text) {
  const version = text.match(/^\s*VERSION=(\d+\.\d+\.\d+)\s*$/m)?.[1];
  const scan = text.match(/^\s*\/tmp\/gitleaks (detect [^\n]*?)\s*$/m)?.[1];
  if (!version || !scan) {
    throw new Error(`${WORKFLOW} no longer holds a VERSION= line and a /tmp/gitleaks detect line`);
  }
  return { version, args: scan.split(/\s+/) };
}

function notScanned(why) {
  console.error(`Secrets scan: NOT SCANNED. ${why}`);
  return 2;
}

export function main(env) {
  const git = (...args) => spawnSync("git", args, { encoding: "utf8", env });
  const top = git("rev-parse", "--show-toplevel");
  if (top.status !== 0) return notScanned("This is not a git checkout.");
  const root = top.stdout.trim();

  let scan;
  try {
    scan = readScanFromWorkflow(readFileSync(join(root, WORKFLOW), "utf8"));
  } catch (error) {
    return notScanned(error.message);
  }

  const found = spawnSync("gitleaks", ["version"], { encoding: "utf8", env });
  if (found.error?.code === "ENOENT" && env.GITHUB_ACTIONS === "true") {
    console.log('Secrets scan: NOT RUN here. The "Secrets scan (working tree)" step of PR Quality Gates runs it.');
    return 0;
  }
  const version = found.stdout?.trim().replace(/^v/, "");
  if (found.status !== 0 || version !== scan.version) {
    return notScanned(
      `Install gitleaks ${scan.version}, the version GitHub runs (found: ${version || "none"}).`,
    );
  }

  const exported = mkdtempSync(join(tmpdir(), "ra-secrets-scan-"));
  try {
    const copy = git("-C", root, "checkout-index", "--all", `--prefix=${exported}${sep}`);
    if (copy.status !== 0) return notScanned(`Could not export the tracked files: ${copy.stderr}`);
    // --verbose only names the file and line (still redacted); it changes no rule.
    const result = spawnSync("gitleaks", [...scan.args, "--verbose"], {
      cwd: exported,
      env,
      stdio: "inherit",
    });
    if (result.status === null) return notScanned("gitleaks did not finish.");
    return result.status;
  } finally {
    rmSync(exported, { recursive: true, force: true });
  }
}
