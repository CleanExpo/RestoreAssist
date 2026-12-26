# CI preflight: find failures locally, not with a PR run

Measured 20/12/2026 from the last 1,000 Actions runs (17/12 15:26 UTC to 20/12 01:27 UTC, REST API):

- 1,000 runs, about 3,700 wall-minutes; median 10 runs per commit, up to 72.
- The 17/12 21:00 UTC hour alone: 397 runs. One agent pushed 31 fix commits to 20 branches in that hour, most for the same
  guard failures (RA-7784 env reads, apiErrorMessage error sinks, no-lucide). Each push starts about 13 workflows.
- Only 3% of runs came from "merge main into branch" updates, so bulk branch updates were not the cause.
- 138 runs (14%) repeated the same commit on the same workflow.

## The rule for agents

1. Run `npm run preflight` before every push. The only option is `--base <ref>` (or `--base=<ref>`). Exit codes:
   - 0: every check preflight runs passed; push.
   - 1: a check failed; fix it first.
   - 2: usage error (unknown option, repeated `--base`, or no value).
   - 3: a check could not run here (install dependencies with `npm ci`, then run it again).
2. Fixing the same guard on many branches: fix it once, prove it with preflight on one branch, then apply it to the others
   one branch at a time, preflight before each push. Never push to many branches in parallel to see what CI says.
3. Only work on branches that have had activity in the last 48 hours; leave the others until someone picks them up.

## What preflight runs

no-lucide, no-emoji, encoding, au-english, design-tokens, gst-callers, api-error-sinks, and eslint (with
`config/eslint.config.mjs`, which carries RA-7784) on the files committed since `origin/main`.

ESLint's own config decides which of those files are linted. A symlink that config takes is linted whether or not it
changed, and preflight fails if it does not end at a committed file (dangling, a directory, an ignored file, a path
outside the repository, or the wrong letter case). Files that did not change are otherwise not linted, so a change to the
ESLint config or baseline can still fail CI elsewhere.

Lint here is stricter than CI: `npm run lint` allows a number of warnings across the repository, preflight allows none in
a changed file. If you edit a file that already has warnings, fix them, or disable that one rule on the line with a
reason.

Preflight does not run type-check, tests (including the static guard tests inside `npm run lint`) or the build, so
exit 0 does not mean CI will be green.

The guards and the lint read the disk, and a push sends `HEAD`. So preflight also fails unless the disk equals `HEAD`:
no edited, deleted, renamed, re-typed or re-moded tracked file, no changed submodule, and no untracked file that is not
ignored. It compares through a throwaway index, so `assume-unchanged` and `skip-worktree` hide nothing. Commit, stash
(`git stash -u`) or remove, then run it again.

Not covered: ignored files are not compared (the guards can still read them), a symlink is compared as a link and not by
what it points to, and line-ending or filter settings that Git normalises are not seen as differences.

## Also in this change

`design-lint`, `check-visuals` and `agent-evals` had no `concurrency` group, so a new push did not cancel the run still going
for the old one. A new push to a pull request now cancels the older run. Every other run (push, schedule, manual) has a
group of its own, so it is never cancelled or dropped from the queue.
