# Full journey audit, RestoreAssist, round 1 (21/12/2026)

## Step 0: the ratchet

1. **Metric:** revenue and safety journeys LIVE AND PROVEN (both lanes) ÷ journeys inventoried, plus open P0/P1 defects.
2. **Baseline (measured at end of Discover/Map, round 1):** 0 of 10 journeys proven (0%). 0 P0, 4 P1 open. See `scorecard.md`.
3. **Target:** 100% of revenue and safety journeys proven by lane A and lane B; 0 open P0/P1.
4. **Budget:** round 1 = one agent context window, no spend. Real charges, emails to real people,
   production accounts, production data changes and merges are owner-gated: prepared in
   `needs-go/`, not run.

## What this round is

- Lane A (Claude Code) only. Lane B (Cursor, the second lane until Tue 22/12/2026 09:00
  Brisbane) gets `inventory.csv` and `journeys.md` only and re-tests from a fresh clone.
- Code audited: `main` at `fea8e651793a0a5d645d8f1b39777563f1b56626`.
- Production observed: `https://restoreassist.app/api/health` reported
  `deploymentSha: fea8e651793a0a5d645d8f1b39777563f1b56626` on 20/12/2026 17:41 UTC, so the
  code read here is the code running live.

## Method and its limits (stated, not hidden)

| Check | How | Limit |
|---|---|---|
| Inventory | `inventory.csv`, generated from the file tree (212 pages, 608 API routes, 33 cron routes, 13 webhook routes) plus roles, plans, add-ons, integrations | Status `UNVERIFIED` means nothing ran against it this round. `ORPHANED?` / `PLACEHOLDER?` are pattern hits that still need a human read. |
| Production public pages | Real cloud Chromium against `restoreassist.app` at 1440, 768 and 500 px | The cloud browser's minimum width is 500 px, so **390 px is UNVERIFIED** this round. The sandbox's own network refuses `restoreassist.app` (proxy HTTP 403), so local Playwright could not reach production. |
| Connectivity | Static trace UI → API route → Prisma model → consumer for each revenue handoff | No database read, no Stripe/Mailtrap sandbox run: owner-gated or no credentials in this sandbox. |
| Signed-in journeys | Not run | Needs a local walk database (`.claude/TESTING.md`, RA-8946) or production test accounts (GO). |

## Files

- `inventory.csv`: every route, API route, cron, webhook, role, plan, add-on and integration (857 rows).
- `journeys.md`: the ten revenue and safety journeys, with diagrams and handoffs.
- `coverage-matrix.csv`: journey × step × role × device × input class, lane A result, lane B blank.
- `defects.md`: findings with reproduction, evidence, severity and a Linear-ready title.
- `scorecard.md`: the one-page founder view.
- `disagreements.md`: lane A/B disagreements (empty until lane B reports).
- `needs-go/`: ready-to-run Playwright specs for the owner-gated production journeys.
- `evidence/`: screenshots taken in this round.
