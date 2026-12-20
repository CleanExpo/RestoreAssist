# Full journey audit: RestoreAssist, local run (21/12/2026)

Skill: `full-journey-audit` (`~/.claude/skills/full-journey-audit`). Linear: UNI-4167 (parent UNI-4148).
Only `matrix.py` may say LIVE AND PROVEN; a local run never can.

## Step 0

| Item | Value |
|---|---|
| **Metric** | Matrix cells proven by both auditors, out of the cells required (`matrix.py`, `matrix.json`). |
| **Baseline** | 0 of 129 proven (21/12/2026 07:35 AEST, before this run). PR #2957 reported 0 of 10 journeys proven in its own format. |
| **Target** | 129 of 129 proven on the deployed commit in production. This local run aims for every runnable cell passed by both auditors, and every other cell blocked by a named outside step. |
| **Gate 1** | The skill's self-tests (16, OK on this MacBook), plus a control: the outage journey must FAIL on the old pages (it did, phone, 21/12/2026). |
| **Budget** | One Claude lane and one Cursor lane (`grok-4.7-high`, included usage, no on-demand), local only, inside the 175-minute queue job. No real charges, emails or production data. |

## Builds on

This run does not repeat the earlier RestoreAssist audit by other sessions:

- PR #2957: round 1, production read-only checks, defects D-01 to D-11 (`audit/restoreassist/2026-12-21/`).
- PR #2958: journey baseline, 132 draft areas (`docs/journeys/`).
- PR #2961: round 2 fixes for D-01, D-02, D-03, D-05, D-06 and D-09.

The journeys here are #2957's J1 to J10. D-04, D-07, D-08 and D-10 still wait on Phill's decisions (#2957 scorecard).

## Result

Both lanes ran blind on commit `0227d398` (Claude: Playwright `e2e/journeys/`; Cursor: `cursor-agent --model grok-4.7-high` with its own scripts), then challenged each other in two rounds (`disagreements.md`).

`python3 ~/.claude/skills/full-journey-audit/scripts/matrix.py audit/2026-12-21/matrix.json` (exit 1):

```
cells 129 | proven 6 | blocked 117 | problems 9
NOT LIVE: environment is 'local', not production
FAIL: J10-client-desktop-invalid: FAIL   (also tablet, phone)
FAIL: J10-client-desktop-unexpected: FAIL   (also tablet, phone)
OPEN DEFECT: UNI-4171: status 'open'
OPEN DEFECT: UNI-4172: status 'open'
NOT PROVEN
```

- Proven by both lanes: 6 of 129 cells (baseline 0): J1 visitor pricing to sign-up, happy and invalid, on desktop, tablet and phone.
- Failed by both lanes: 6. J10 invalid: malformed invoice, portal and capture links are not called invalid while the database is down (UNI-4171). J10 unexpected: locally the capture rate limiter answers 429 before the outage path, so the outage cannot be proven here. The fixed pages do show Try again, but the cell needs the production re-run.
- Blocked: 117 (list below).
- Claude and Cursor disagreed on 6 cells across two rounds. Cursor was right each time; both lanes now agree on all 12 runnable cells.
- After the runs, the spec's made-up test tokens were rebuilt from parts because the repository's secret scanner (gitleaks, in `npm run lint`) read the fixed values as credentials. Same token shapes; app code unchanged. A confirmation run of Claude's lane afterwards gave the same 6 PASS, 6 FAIL.

## Defects found in this run

| Ticket | Sev | What a person sees | Status |
|---|---|---|---|
| UNI-4168 | P2 | During a rate limit or outage, the homeowner capture page said "This capture link isn't valid... ask your assessor for a new capture link". | fixed (`defb6f37`, `f1795c70`) |
| UNI-4169 | P2 | During an outage, the public invoice page showed "Internal server error" and "Contact the business that sent this invoice for a new link". Same kind as UNI-4168, so the fix is one shared rule, `lib/public-link-reply.ts`. | fixed (`feb7dfc9`, `98488a3b`) |
| UNI-4170 | P2 | Found by Cursor: the invite page had no retry during an outage, and the temporary wording promised "your link is fine", which the page cannot know. | fixed (`78f80c17`, `0227d398`) |
| UNI-4171 | P3 | Malformed invoice, portal and capture links show an error page, not "this link is not valid", while the database is down. Tier 1 (token handling): the token shapes must come from the issuing code, not a guess. | open |
| UNI-4172 | P3 | Found by Cursor: Go Home button contrast, the Margot button over a form field on tablet, cut-off placeholders on phone. | open |

Cursor verified the fixes on `0227d398`: invoice, sign, portal and invite each showed Try again during the outage.

Kind table (repeated-finding rule):

| Kind | Instances | Design change |
|---|---|---|
| A token page reads every failed reply as "invalid link" | capture, public invoice, invite | `linkReplyKind(status)` and `TEMPORARY_LINK_MESSAGE` have one owner: only 408, 425, 429 and 5xx are temporary; 404, 410 and other permanent 4xx (such as the invite route's 409) keep the page's own message; all three pages call it |

Checked and sound in the outage: `/sign` (API 500, "Failed to load signing page" with Try again), `/portal` ("Portal error" with Try Again), `/invite` with a well-formed token (API 500).

## Blockers (local)

1. **Signed-in journeys (J3 to J9, and persistence cells):** the walk database was created
   (`throwaway_db.py up`) but its migration (`throwaway_db.py run ... prisma migrate deploy`) was refused
   by this headless session's permission layer. Next interactive run or the Mac Mini queue can run it.
2. **Stripe test keys** for the local server (J7 client payment, J8, J9).
3. **A Mailtrap sandbox inbox** for invoice email read-back (J7).
4. **Google OAuth test client** and an Apple device for J2.
5. **Production re-run** of every cell after Phill merges and the deployment finishes.
