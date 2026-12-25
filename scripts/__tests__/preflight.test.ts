import { execFileSync, spawnSync } from "node:child_process";
import {
  chmodSync,
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  symlinkSync,
  utimesSync,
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

// One rule: exit 0 only when the disk equals HEAD (apart from ignored files),
// whatever the kind of difference and whatever the file type.
describe("preflight: the disk must equal HEAD", () => {
  const ROW = "FAIL    working tree equals HEAD";

  /** A repo whose work branch has committed docs/note.md and run.sh. */
  function committed() {
    const dir = repo();
    write(dir, "docs/note.md", "one\n");
    write(dir, "run.sh", "echo\n");
    commit(dir);
    return dir;
  }

  function refused(dir: string) {
    const r = preflight(dir);
    expect(r.out).toContain(ROW);
    expect(r.status).toBe(1);
  }

  const kinds: [string, (dir: string) => void][] = [
    ["an unstaged edit", (d) => write(d, "docs/note.md", "two\n")],
    [
      "a staged edit",
      (d) => {
        write(d, "docs/note.md", "two\n");
        git(d, "add", "docs/note.md");
      },
    ],
    ["a deleted file", (d) => rmSync(path.join(d, "docs/note.md"))],
    ["a staged deletion", (d) => git(d, "rm", "-q", "docs/note.md")],
    [
      "a renamed file",
      (d) =>
        renameSync(
          path.join(d, "docs/note.md"),
          path.join(d, "docs/moved.md"),
        ),
    ],
    ["a mode change", (d) => chmodSync(path.join(d, "run.sh"), 0o755)],
    [
      "a mode change with core.filemode off",
      (d) => {
        git(d, "config", "core.filemode", "false");
        chmodSync(path.join(d, "run.sh"), 0o755);
      },
    ],
    [
      "a file replaced by a symlink",
      (d) => {
        rmSync(path.join(d, "docs/note.md"));
        symlinkSync("../run.sh", path.join(d, "docs/note.md"));
      },
    ],
    ["an untracked file", (d) => write(d, "docs/new.md", "new\n")],
    [
      "an edit hidden by assume-unchanged",
      (d) => {
        git(d, "update-index", "--assume-unchanged", "docs/note.md");
        write(d, "docs/note.md", "two\n");
      },
    ],
    [
      "an edit hidden by skip-worktree",
      (d) => {
        git(d, "update-index", "--skip-worktree", "docs/note.md");
        write(d, "docs/note.md", "two\n");
      },
    ],
    [
      "a file removed behind skip-worktree",
      (d) => {
        git(d, "update-index", "--skip-worktree", "docs/note.md");
        rmSync(path.join(d, "docs/note.md"));
      },
    ],
    [
      "a same-size edit with the old timestamp",
      (d) => {
        const file = path.join(d, "docs/note.md");
        const old = new Date("2001-01-01T00:00:00Z");
        utimesSync(file, old, old);
        git(d, "update-index", "--refresh");
        git(d, "config", "core.trustctime", "false");
        writeFileSync(file, "two\n");
        utimesSync(file, old, old);
      },
    ],
  ];

  it.each(kinds)("refuses %s", (_name, change) => {
    const dir = committed();
    change(dir);
    refused(dir);
  });

  it.each([false, true])(
    "refuses a changed submodule (diff.ignoreSubmodules set: %s)",
    (ignoring) => {
      const sub = repo();
      const dir = committed();
      git(
        dir,
        "-c",
        "protocol.file.allow=always",
        "submodule",
        "add",
        "-q",
        sub,
        "vendor",
      );
      commit(dir);
      if (ignoring) git(dir, "config", "diff.ignoreSubmodules", "all");
      expect(preflight(dir).status).toBe(0);
      write(dir, "vendor/.gitignore", "edited\n");
      refused(dir);
    },
  );

  it("passes a staged copy that differs while the disk equals HEAD", () => {
    const dir = committed();
    write(dir, "docs/note.md", "two\n");
    git(dir, "add", "docs/note.md");
    write(dir, "docs/note.md", "one\n");
    expect(preflight(dir).status).toBe(0);
  });

  // Named limit: ignored files are not source and are not compared.
  it("passes with an ignored file on disk", () => {
    const dir = committed();
    write(dir, "node_modules/extra.js", "x\n");
    expect(preflight(dir).status).toBe(0);
  });

  it("lints a committed symlink that became a file", () => {
    const dir = repo();
    symlinkSync(".gitignore", path.join(dir, "a.ts"));
    commit(dir);
    git(dir, "checkout", "-q", "main");
    git(dir, "merge", "-q", "--ff-only", "work");
    git(dir, "checkout", "-q", "work");
    rmSync(path.join(dir, "a.ts"));
    write(dir, "a.ts", BAD);
    commit(dir);
    const r = preflight(dir);
    expect(r.out).toContain("FAIL    eslint");
  });

  it("leaves the real index alone", () => {
    const dir = committed();
    git(dir, "update-index", "--assume-unchanged", "docs/note.md");
    const before = readFileSync(path.join(dir, ".git/index"));
    preflight(dir);
    expect(readFileSync(path.join(dir, ".git/index")).equals(before)).toBe(true);
  });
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
