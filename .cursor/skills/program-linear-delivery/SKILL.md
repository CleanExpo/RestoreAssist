---
name: program-linear-delivery
description: >-
  Full Functionality Program delivery: Linear RA team, wave epics, tracker
  updates, PR scope ≤100 files, npm-only scripts. Use for wave work, PR #2582
  style branches, pilot runbooks.
---

# Program & Linear delivery

> **Golden rule:** PRs must stay **≤100 changed files** (`scripts/check-pr-scope.mjs`). No `pnpm` in tracked scripts or runbooks — **npm / npx only** (`check:release-bootstrap`).

## Artifacts

| Doc | Role |
|-----|------|
| `RESTOREASSIST-FULL-FUNCTIONALITY-PROGRAM.md` | Wave checkboxes W0–W6 |
| `WAVE-PILOT-RUNBOOKS.md` | Pilot checklists (consolidated) |
| Linear team **RA** | Epics tagged `wave-0` … `wave-6`; parent journey **RA-8184** |

## Linear workflow

1. Pick issue on team **RA** (Todo / Backlog) with clear acceptance criteria.
2. Mark **In Progress** in Linear when starting.
3. Load the **domain skill** from `restoreassist-program` router for the code area.
4. On merge: tick tracker row + mark Linear **Done**.

API: GraphQL `https://api.linear.app/graphql`, header `Authorization: $LINEAR_API_KEY` (never print key).

## Verify wave program

```bash
bash scripts/wave-program-verify.sh
```

## PR hygiene

```bash
PR_CHANGED_FILES=$(git diff --name-only origin/main...HEAD | wc -l) node scripts/check-pr-scope.mjs
node scripts/ci/check-release-bootstrap.mjs
```

## Branch

Program branch: `program/full-functionality-waves-1-6` (or successor); rebase/merge `main` before claiming green CI.