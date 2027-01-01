# Full journey audit, RestoreAssist, round 2, 22/12/2026

Start with `summary.md`. Tickets: UNI-4148, run UNI-4167. Round 1 is in `../2026-12-21/`.

## Step 0: the bar

1. **Metric:** journeys LIVE AND PROVEN ÷ journeys found. Second measure: defects a customer finds each month.
2. **Baseline:** 0 of 10 (round 1, `signoff_gate.py`).
3. **Target:** 10 of 10, and customer-found defects cut to a tenth. That monthly count has not been measured.
4. **Checks:** the two specs below, `check_evidence.py` and `signoff_gate.py`.
5. **Budget:** one run, 180 minutes, subscription accounts only.

## What this round covers

Round 2 was meant to run every owner journey signed in. There is no RestoreAssist owner log-in in 1Password, so it ran what
a signed-out person can do: round 1's eight rows again, and eleven new ones. `docs/audit/test-accounts.md` has the detail.

Every check ran on https://restoreassist.app, on desktop, tablet and phone. `../2026-12-21/__tests__/read-only.ts` stops
every request that is not GET or HEAD inside the browser, so nothing was created, sent or paid.

## The commit

`11f8789178330e024ad407525eaf901599d9ad73`, read from `/api/health`: the same answer 20 times in a row before the run and 20
times after, and checked again by each worker during it. The site was updated twice while this round was being prepared. One
run was cut off by the second update, and one before it was replaced after a check was tightened. Neither is used.

## Seen to fail

Each new row was broken on purpose in the browser, on the phone size, and went red:

| Fault (`PLANT=`) | Went red |
|---|---|
| `false-success`: the server claims success | J1e, J1f |
| `dead`: one public page is missing | J1g |
| `axe`: a form control with no name | J1h (contact page) |
| `no-google`: the Google button is removed | J2a |
| `open`: signed-out data requests are answered | J3b, J4a, J5a, J6a, J7a, J9a |

J1f stayed green the first time, because it accepted any error message. It was tightened, then went red.

## Run it again

```bash
cd docs/audit/full-journey/2026-12-22/__tests__
PROD_SHA=<deploymentSha from /api/health> LANE=<new folder name> npx playwright test -c playwright.config.ts
python3 ../../2026-12-21/check_evidence.py ..
```

`lane-a` holds the results the matrix quotes. Do not overwrite it unless the matrix changes in the same commit. These specs
check production, so they are not in the pull request checks. That means no row has the permanent regression test that LIVE
AND PROVEN asks for.
