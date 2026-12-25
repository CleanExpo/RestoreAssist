import { execFileSync, spawnSync } from "node:child_process";
import {
  chmodSync,
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";

const ROOT = path.resolve(__dirname, "../..");
const GUARDS = [
  "no-lucide",
  "no-emoji",
  "encoding",
  "au-english",
  "design-tokens",
  "gst-callers",
  "api-error-sinks",
];

const made: string[] = [];
afterEach(() => {
  for (const dir of made.splice(0))
    rmSync(dir, { recursive: true, force: true });
});

function write(dir: string, file: string, body: string) {
  mkdirSync(path.dirname(path.join(dir, file)), { recursive: true });
  writeFileSync(path.join(dir, file), body);
}

function git(dir: string, ...args: string[]) {
  execFileSync("git", args, { cwd: dir, stdio: "ignore" });
}

function commit(dir: string) {
  git(dir, "add", "-A");
  git(
    dir,
    "-c",
    "user.name=t",
    "-c",
    "user.email=t@example.invalid",
    "-c",
    "commit.gpgsign=false",
    "-c",
    "core.hooksPath=/dev/null",
    "commit",
    "-qm",
    "c",
  );
}

/** A throwaway repo with stub guards and an eslint that fails on LINT_ERROR. */
function repo() {
  const dir = mkdtempSync(path.join(tmpdir(), "preflight-"));
  made.push(dir);
  mkdirSync(path.join(dir, "scripts"));
  copyFileSync(
    path.join(ROOT, "scripts/preflight.mjs"),
    path.join(dir, "scripts/preflight.mjs"),
  );
  for (const g of GUARDS) write(dir, `scripts/check-${g}.mjs`, "");
  write(
    dir,
    "node_modules/.bin/eslint",
    `#!/usr/bin/env node
const fs = require("node:fs");
const bad = process.argv.slice(2).filter((f) => /\\.[cm]?[jt]sx?$/.test(f) && !f.startsWith("config/"))
  .filter((f) => fs.readFileSync(f, "utf8").includes("LINT_" + "ERROR"));
if (bad.length) { console.log(bad.join("\\n")); process.exit(1); }
`,
  );
  chmodSync(path.join(dir, "node_modules/.bin/eslint"), 0o755);
  write(dir, ".gitignore", "node_modules/\n");
  git(dir, "init", "-q", "-b", "main");
  commit(dir);
  git(dir, "checkout", "-qb", "work");
  return dir;
}

function preflight(dir: string, args = ["--base", "main"]) {
  const r = spawnSync(process.execPath, ["scripts/preflight.mjs", ...args], {
    cwd: dir,
    encoding: "utf8",
  });
  return { status: r.status, out: `${r.stdout}${r.stderr}` };
}

const BAD = "// LINT_ERROR\n";

describe("preflight", () => {
  it("passes a clean repo", () => {
    expect(preflight(repo()).status).toBe(0);
  });

  it.each(["new.ts", "new.cjs", "new.mts", "new.cts"])(
    "lints the untracked file %s",
    (file) => {
      const dir = repo();
      write(dir, file, BAD);
      expect(preflight(dir).status).toBe(1);
    },
  );

  it.each(["a.cjs", "a.mts", "a.cts"])("lints the committed file %s", (file) => {
    const dir = repo();
    write(dir, file, BAD);
    commit(dir);
    expect(preflight(dir).status).toBe(1);
  });

  it("fails when a guard script is missing", () => {
    const dir = repo();
    rmSync(path.join(dir, "scripts/check-encoding.mjs"));
    commit(dir);
    const r = preflight(dir);
    expect(r.out).toContain("FAIL    encoding");
    expect(r.status).toBe(1);
  });

  it("fails a guard whose own finding mentions a missing module", () => {
    const dir = repo();
    write(
      dir,
      "scripts/check-encoding.mjs",
      'console.error("Cannot find module in a.ts"); process.exit(1);',
    );
    commit(dir);
    const r = preflight(dir);
    expect(r.out).toContain("FAIL    encoding");
    expect(r.status).toBe(1);
  });

  it("skips a guard that could not start because a package is absent", () => {
    const dir = repo();
    write(
      dir,
      "scripts/check-encoding.mjs",
      'import "preflight-absent-package";',
    );
    commit(dir);
    const r = preflight(dir);
    expect(r.out).toContain("SKIPPED encoding");
    expect(r.status).toBe(3);
  });

  it("fails when the staged copy differs from the linted copy", () => {
    const dir = repo();
    write(dir, "a.ts", BAD);
    git(dir, "add", "a.ts");
    write(dir, "a.ts", "\n");
    expect(preflight(dir).status).toBe(1);
  });

  it("fails when the committed copy differs from the linted copy", () => {
    const dir = repo();
    write(dir, "a.ts", BAD);
    commit(dir);
    write(dir, "a.ts", "\n");
    expect(preflight(dir).status).toBe(1);
  });

  // The guards read the disk, so any tracked file that differs from what would
  // be pushed makes their result meaningless, whatever its extension.
  it.each(["docs/note.md", "CLAUDE.md", "data.json", "style.css"])(
    "fails when the committed copy of %s differs from disk",
    (file) => {
      const dir = repo();
      write(dir, file, "committed\n");
      commit(dir);
      write(dir, file, "clean\n");
      expect(preflight(dir).status).toBe(1);
    },
  );

  it("fails when the staged copy of a Markdown file differs from disk", () => {
    const dir = repo();
    write(dir, "docs/note.md", "staged\n");
    git(dir, "add", "docs/note.md");
    write(dir, "docs/note.md", "clean\n");
    expect(preflight(dir).status).toBe(1);
  });

  it("fails when a file the branch never touched is edited on disk", () => {
    const dir = repo();
    write(dir, ".gitignore", "node_modules/\n# local edit\n");
    expect(preflight(dir).status).toBe(1);
  });

  it.each([[["--base"]], [["--base", "--other"]]])(
    "rejects %j as a usage error",
    (args) => {
      const r = preflight(repo(), args);
      expect(r.status).toBe(2);
      expect(r.out).toContain("usage:");
    },
  );
});

describe("workflow concurrency", () => {
  it.each(["design-lint", "check-visuals", "agent-evals"])(
    "%s never puts two runs that are not pull requests in one group",
    (name) => {
      const yml = readFileSync(
        path.join(ROOT, `.github/workflows/${name}.yml`),
        "utf8",
      );
      expect(yml).toContain(
        `group: ${name}-\${{ github.event.pull_request.number || github.run_id }}`,
      );
    },
  );
});
