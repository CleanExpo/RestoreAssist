# Claude and Cursor disagreements, RestoreAssist, 21/12/2026

Both lanes ran the 12 runnable cells blind. Cursor used `cursor-agent --model grok-4.7-high` with
`.cursor/rules/full-journey-audit.mdc` and wrote its own scripts; it did not see Claude's results.
Its reports are in `evidence/cursor-r1/findings.md` (commit `98488a3b`) and `evidence/cursor/findings.md`
(commit `0227d398`). Every row below is also in `matrix.json` under `disagreements`.

| Round | Cells | Claude | Cursor | Recorded re-run | Who was right |
|---|---|---|---|---|---|
| 1 | J10 invalid x3 | PASS (checked `/sign` and `/invite` only) | FAIL (invoice, portal, capture malformed links not called invalid) | Claude spec broadened to all five token routes, re-run on `0227d398`: FAIL | Cursor. Ticket UNI-4171. |
| 1 | J10 unexpected (invite leg) | not checked | FAIL: invite page had no retry; "your link is fine" over-claimed | Fix `0227d398` plus test `app/__tests__/invite-temporary-error.test.tsx`; Cursor round 2: invite holds | Cursor. Ticket UNI-4170, fixed. |
| 2 | J10 unexpected x3 | PASS | FAIL: capture answered 429, which is not proof of an outage | Claude spec now requires each token API to answer 5xx; re-run on `0227d398`: FAIL "/api/capture/ must answer 5xx during the outage, got 429" | Cursor. Locally the capture rate limiter fails closed without Upstash, so the outage path is unreachable; the production re-run decides. |
| 2 | J1 x6 | PASS | PASS, held under challenge | none needed | agree |

After round 2 both lanes agree on all 12 runnable cells: 6 PASS, 6 FAIL.

Lesson for the audit spec: an outage check must assert the API status it exercised, not only what
the page shows; a page can show the right retry for the wrong reason.
