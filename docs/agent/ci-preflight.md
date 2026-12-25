# CI preflight: find failures locally, not with a PR run

Measured 20/12/2026 from the last 1,000 Actions runs (17/12 15:26 UTC to 20/12 01:27 UTC, REST API):

- 1,000 runs, about 3,700 wall-minutes; median 10 runs per commit, up to 72.
- The 17/12 21:00 UTC hour alone: 397 runs. One agent pushed 31 fix commits to 20 branches in that hour, most for the same
  guard failures (RA-7784 env reads, apiErrorMessage error sinks, no-lucide). Each push starts about 13 workflows.
- Only 3% of runs came from "merge main into branch" updates, so bulk branch updates were not the cause.
- 138 runs (14%) repeated the same commit on the same workflow.

## The rule for agents

1. Run `npm run preflight` before every push. Exit 0 = push. Exit 1 = fix first. Exit 3 = some checks could not run here
   (install dependencies with `npm ci`, then run it again).
2. Fixing the same guard on many branches: fix it once, prove it with preflight on one branch, then apply it to the others
   one branch at a time, preflight before each push. Never push to many branches in parallel to see what CI says.
3. Only work on branches that have had activity in the last 48 hours; leave the others until someone picks them up.

## What preflight runs

no-lucide, no-emoji, encoding, au-english, design-tokens, gst-callers, api-error-sinks, and eslint on the files changed since
`origin/main` (with `config/eslint.config.mjs`, which carries RA-7784).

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
