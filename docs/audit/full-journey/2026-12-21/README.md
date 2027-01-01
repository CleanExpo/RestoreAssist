# Full journey audit, RestoreAssist, production pass, 21/12/2026

Start with `summary.md`. Ticket: UNI-4148.

## Step 0: the bar

1. **Metric:** journeys LIVE AND PROVEN ÷ journeys found. Second measure: defects a customer finds each month.
2. **Baseline:** 0 of 10. Round 1 mapped the ten journeys and proved none (`audit/restoreassist/2026-12-21/scorecard.md`).
3. **Target:** 10 of 10, and customer-found defects cut to a tenth. That monthly count has not been measured.
4. **Checks:** `npm run type-check`, `npm run lint`, and the two Playwright runs below.
5. **Budget:** one run, 180 minutes, subscription accounts only.

## What this pass covers

Only what a signed-out visitor or client can do on https://restoreassist.app, on desktop, tablet and phone. It was read-only:
`__tests__/read-only.ts` stops every request that is not GET or HEAD inside the browser. There is no
`docs/audit/test-accounts.md`, so nothing was signed in, created, sent or paid.

Other work this pass does not repeat:

- Round 1 (same pull request, #2957): the inventory, journey map and code-reading defects, in `audit/restoreassist/2026-12-21/`.
- The local run (#2964): both lanes on a local build, 6 of 129 rows passed by both. A local pass is not a production pass.

## The two lanes

| Lane | Tool and model | Spec | Report |
|---|---|---|---|
| A | Claude Code, claude-opus-5-5 | `__tests__/production.spec.ts` | `evidence/lane-a/results.json` |
| B | Cursor CLI, grok-4.7-high | `__tests__/laneb.spec.ts` | `evidence/lane-b/results.json` |

Lane B got the eight rows with the expected results, the site address and the read-only fixture. It did not get lane A's
spec or results. Local folder paths were removed from both reports; nothing else in them was changed. Lane B's
report says `pw/` for the folder now called `__tests__/`, and one path line in its spec was changed so it loads in this repository.

## Seen to fail

Lane A's checks were broken on purpose in the browser, and each went red for its own reason:

| Fault (`PLANT=`) | Went red |
|---|---|
| `robots`: page allows search engines | all five J10 pages |
| `field`: password field locked | J1a |
| `write`: page sends a sign-up | J1b |
| `return`: login forgets the way back | J3a, J8a |

J1c, J1d and J10z already fail on the live site.

## Run it again

```bash
cd docs/audit/full-journey/2026-12-21/__tests__
PROD_SHA=<deploymentSha from /api/health> LANE=lane-a-rerun npx playwright test -c playwright.config.ts production.spec.ts
python3 ../check_evidence.py
```

`LANE` names the evidence folder. Use a new name each time, as above: `lane-a` and `lane-b` hold the results the matrix
quotes for commit `5414ec69`, and must not be overwritten. `check_evidence.py` checks those committed results. To replace
them, run both lanes on the new commit and update the matrix in the same change.

Screen sizes are Playwright's iPad Pro 11 (834 wide) and iPhone 15 (393 wide), and 1440 for desktop. 768 and 390 were not tested.

Lane B's spec is kept as Cursor wrote it. Fix two gaps before its next run:

- J1c looks for a New Zealand control but does not use it. It failed because there is none; a label alone must not pass.
- J10 accepts "Too many requests" after the refresh. The first load of each link is checked properly.

These specs check production, so they are not in the pull request checks.
