# Testing — RestoreAssist

## Quick Reference

```bash
# Type check (fastest verification — run after every change)
npm run type-check

# Lint (runs the static guard tests first)
npm run lint

# Static guard tests only
npm run check:static-guards

# E2E tests (all)
npx --no-install playwright test

# E2E tests (single file)
npx --no-install playwright test e2e/auth.spec.ts

# E2E tests (headed — see browser)
npx --no-install playwright test --headed

# Unit suite (canonical local receipt — RA-7435)
npm run test:unit

# Interview-engine slice only
npx --no-install vitest run --config config/vitest.config.js lib/interview/__tests__/

# Build check (full production build; not needed before a push, see below)
npm run build
```

Before a push, do not run the app build locally just to prove it builds. GitHub's
"Quality Checks" runs it and is required to merge into `main`, and the release
gate's local copy of CI skips its type check, lint and build steps
(`.github/ci-mirror.exempt.json`, RA-8943). Pass `npm run type-check` and
`npm run lint` to the release gate as `--test` commands so each still runs once
on this machine. The local copy of CI still builds the production image when a
change touches that workflow's listed paths.

Static guard tests (`*.guard.test.ts(x)` and the tests under
`app/api/__tests__/`) read source files from disk, so choosing tests by imports
misses them. `npm run lint` runs them first, which puts them in front of every
review: the release gate runs `lint` before it calls a reviewer (RA-8910). Name
a new test of this kind `*.guard.test.ts` so it is picked up. This run allows each
test 120 s, because these tests read many files and a loaded machine can push one
that takes 3 s past the 20 s default.

`npm run test:unit` is `vitest run --config config/vitest.config.js`. Files run
one at a time (`maxWorkers: 1`) so DB-touching fixtures cannot race. Expect
several minutes of wall clock — most of it is per-file startup, not assertion
time. CI runs `npm run test:unit:full` (same Vitest suite plus the pilot
harness) with `DATABASE_URL` set; without that env some files skip locally.

Do not wrap `test:unit` in a timeout below about ten minutes. A 480-second
wrapper kills a healthy run with exit 124, and the failure count is then
unknown (RA-7435). A completed run exits 0 (all green) or 1 (known failures).
Each test already has a 20-second `testTimeout` (RA-7444), so a stuck case
fails rather than hanging the file.

## Before You Say You're Done

1. Run `npm run type-check` — must pass with zero errors
2. If you changed API routes: verify with `curl` or browser
3. If you changed Prisma schema: run `npx prisma migrate dev --name descriptive_name`
4. If you changed UI components: check responsive at mobile (375px) and desktop (1280px)
5. If you changed integration logic: verify fire-and-forget pattern (no `await` in request handler)
6. Provide a verification checklist per `.claude/rules/verification-gate.md`
7. If the ticket changes one of the ten job-flow steps, it also needs the recorded walk:
   [`.claude/JOB-FLOW-WALK.md`](JOB-FLOW-WALK.md).

## Test Data Setup

The dev database is Supabase PostgreSQL. Connection details in `.env.local`:

- `DATABASE_URL` — pooled connection (port 6543, append `?pgbouncer=true`)
- `DIRECT_URL` — direct connection (port 5432, for migrations)

No seed script exists. Create test data via the dashboard UI or API routes.

## Local walk database (RA-8946)

A recorded job-flow walk ([`JOB-FLOW-WALK.md`](JOB-FLOW-WALK.md)) runs against a
throwaway local database, never the Supabase database in `.env.local`. Build it with
the one launcher the Supabase write gate permits for migrations:

```bash
/opt/homebrew/bin/python3 -I -S ~/.claude/skills/supabase-write-gate/scripts/throwaway_db.py up --dir <folder>
/opt/homebrew/bin/python3 -I -S ~/.claude/skills/supabase-write-gate/scripts/throwaway_db.py run --dir <folder> -- npx --no-install prisma migrate deploy
/opt/homebrew/bin/python3 -I -S ~/.claude/skills/supabase-write-gate/scripts/throwaway_db.py url --dir <folder>
/opt/homebrew/bin/python3 -I -S ~/.claude/skills/supabase-write-gate/scripts/throwaway_db.py down --dir <folder>
```

`<folder>` is a literal path outside the repo, for example
`/Volumes/Mini Mini 2T Storage/hot/walk-db-ra-9019`. Its parent must already exist and
the folder itself must not: `up` creates only that last folder. Type the path on every
line. A `D=...` assignment in the same command makes the gate refuse it, and a separate
command does not keep the variable.

`up` prints `postgresql://walk:walk@127.0.0.1:<port>/walk`; `url` prints it again at any
time; `down`, once the walk is recorded, stops and removes its own container and nothing
else. It never deletes a file or a folder: `<folder>` and its marker stay until you remove
them yourself. If Docker cannot be asked, `down` removes nothing and says so; run it again.
Write the interpreter and launcher path in full, as above: the gate reads the command
text, so `python3`, `$L` or a missing `-I -S` is refused. `/usr/bin/python3` works too.

Run `run` from the worktree root. `up` starts its own `pgvector/pgvector:pg16` container,
the image CI uses, published on the loopback addresses only (127.0.0.1 and `[::1]`, one
port). `run` sets `DATABASE_URL` and `DIRECT_URL`
to that container and removes every other database variable. It also points `.env`
loading at an empty file, then runs the migration under macOS `sandbox-exec`. The
sandbox lets the migration connect only to that container's port.

Do not run `prisma migrate deploy` any other way, even with a loopback `DATABASE_URL`.
`prisma.config.ts` prefers `DIRECT_URL` from `.env`, so the inline URL does not decide
where the migration lands. The gate refuses that form.

The launcher needs macOS and a running Docker; elsewhere it refuses.

## E2E Test Structure

```
e2e/
├── auth.spec.ts          # Login/signup/logout flows
├── billing.spec.ts       # Stripe checkout + subscription
├── crm-health.spec.ts    # CRM dashboard data loading
├── health.spec.ts        # Basic page health checks
├── navigation.spec.ts    # Route navigation + deep links
├── procurement.spec.ts   # Cost library + procurement flows
├── warehouse.spec.ts     # Equipment/warehouse management
└── workshop.spec.ts      # Report workshop + AI generation
```

Config: `config/playwright.config.ts` — runs against `http://localhost:3000`, parallel in CI.

## Mocking Conventions

- No mock libraries in use. E2E tests hit real API routes against the dev database.
- Integration tests for external services (Xero, Stripe, etc.) use `lib/integrations/mock-data.ts` and `lib/integrations/dev-mode.ts` for local development.
- Unit tests in `lib/interview/__tests__/` test pure functions without mocks.

## Regression Areas

After changes to these areas, run the corresponding checks:

| Area              | Verify                                              |
| ----------------- | --------------------------------------------------- |
| Auth / middleware | `npx playwright test e2e/auth.spec.ts`              |
| Inspection CRUD   | `curl` the `/api/inspections` endpoints             |
| Report generation | Generate a test report via dashboard                |
| Invoice system    | `npx playwright test e2e/billing.spec.ts`           |
| Integration sync  | Check `IntegrationSyncLog` for errors after sync    |
| Prisma schema     | `npx prisma validate` then `npx prisma migrate dev` |
| Agent hooks       | `bash .claude/hooks/tests/test-guards.sh`           |
| Verifier metrics  | `bash .claude/hooks/tests/test-ledger-append.sh`    |

## Testing the agent's own configuration

The hooks, skills and rules under `.claude/` steer every session, and they are the
one part of this repo that no other suite covers.

```bash
bash .claude/hooks/tests/test-guards.sh        # the two PreToolUse guards
bash .claude/hooks/tests/test-hook-resolution.sh # settings.json hook commands with a wrong CLAUDE_PROJECT_DIR
bash .claude/hooks/tests/test-ledger-append.sh # the Stop hook's metrics write
bash scripts/test-stop-hook-loop-guard.sh # the Stop hooks cannot hold a turn open
bash scripts/agent-evals/check.sh                            # skills, rules and CLAUDE.md
```

All of them run in `.github/workflows/agent-evals.yml` on any change to
`CLAUDE.md`, `AGENTS.md`, `docs/project/REVIEW.md`, `.claude/**`, `scripts/agent-evals/**`,
`scripts/test-stop-hook-loop-guard.sh`, or the workflow itself, and nightly. None needs an API key or a network.

### The guard tests

The suite ends by neutering each guard and re-running the deny cases. If an inert
guard still reads as a deny, it reports `BROKEN` and exits non-zero, because an
assertion that passes against a guard doing nothing is not testing the guard.

That check exists because of what it found. Both guards previously lived inline in
`.claude/settings.local.json`, read `$CLAUDE_TOOL_INPUT` and `$CLAUDE_FILE_PATH`
(variables Claude Code does not set — the payload arrives as JSON on stdin), and
exited 1 on a match. Exit 1 is a non-blocking hook error; only exit 2, or a
`permissionDecision` of `"deny"`, blocks. So for as long as they existed they
printed the word `BLOCKED` and let the call through. Two independent defects, in a
control everyone believed was holding.

The lesson generalises: **a hook is not a control until you have watched it refuse
something.** Add a deny case and a dead-check for any guard you add.

### The evals

`scripts/agent-evals/` covers the rest of the configuration: 62 skills, 33 rules, the always-on
rule files, and `CLAUDE.md`. Each case is a mistake that actually happened here,
and ships with the defective answer recorded alongside the good one. The suite
runs both, and reports a case `BROKEN` if its DEFECTIVE answer also passes —
which is the same doctrine as above, applied to a check rather than a hook.

`bash scripts/agent-evals/check.sh --live` calls a real agent instead of reading the recorded
answers, and costs whatever that agent costs. See `scripts/agent-evals/README.md`.

### The ledger write

`.claude/hooks/lib/ledger-append.sh` records each verification as the Stop hook
produces it, because `.claude/verifier-reports/` is gitignored and sweeping it
afterwards only works on a machine that still has it. Each verification becomes
its own one-line file in `scripts/observability/verifier-ledger.d/`;
`scripts/observability/verifier-ledger.jsonl` is frozen history and is never
appended again. A shared append-only file made every open branch conflict
whenever one merged — see `docs/observability/README.md`.

Its test pins the properties that are easy to break silently. The shell writer
and `collect-verifier-metrics.ts` write into the same directory and are read back
by the same `readLedger()`, so their line shapes must match key for key and their
file names must match character for character. Both are held to
`scripts/observability/__tests__/ledger-name-vectors.json`, a list of names
computed by neither writer, and one session recording the domains `a/b` and
`a?b` in the same second must leave two files, not one. What a report becomes
in its line is held to `scripts/observability/__tests__/ledger-report-vectors.json`:
lines written by hand from the report rule in `ledger.ts`, plus every kind of
JSON value tried as the whole report, as the status and as each count. A report
whose count is `1e400`, or that is a list and not an object, must still leave a
record from both writers, and the suite compares what the shell wrote on disk
with what `ledger.ts` writes for the same report. It feeds what the shell wrote
through `readLedger()` and `summarise()` and checks the status survives, not just
the row count. And it runs two real git branches that each record a
verification, then requires them to touch no file in common, to merge without a
conflict, and to leave the frozen file unchanged. `scripts/observability/__tests__/ledger.test.ts`
covers the TypeScript side: naming, de-duplication of old and new entries, and
the files a reader ignores.

The write can never fail a Stop — a missing, malformed, skipped or unwritable
target all return 0 silently. `VERIFIER_LEDGER_SKIP=1` turns it off,
`VERIFIER_LEDGER_DIR=<dir>` sends entries elsewhere, and the older
`VERIFIER_LEDGER_PATH=<file>.jsonl` still works but is mapped to the sibling
directory `<file>.d/`, so the named file itself is never appended to.
