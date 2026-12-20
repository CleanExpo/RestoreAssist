---
name: full-journey-audit
description: Run a full end-to-end user journey, functionality and integration audit of an application until every feature is LIVE AND PROVEN, with two independent AI lanes (Claude Code plus the second lane the release gate currently accepts) testing and challenging each other. Use when asked for a full app audit, journey audit, commercial-readiness check, "live and proven" sign-off, or /full-journey-audit.
---

# Full Journey Audit: LIVE AND PROVEN

Completion standard: every feature is connected, operational, persistent, tested and
independently verified in production with safe test data. Code existing, a build
passing or a page loading is NOT evidence.

Built on ten-x-ratchet: a metric before work, independent judges, the bar only goes up,
honest stop rules.

## Step 0: set the ratchet (before any testing)

Write these four lines at the top of `audit/<app>/<date>/README.md`:

1. **Metric:** journeys LIVE AND PROVEN ÷ journeys inventoried (plus open P0/P1 defects).
2. **Baseline:** measured at the end of Discover/Map, not guessed.
3. **Target:** 100% of revenue and safety journeys proven; 0 open P0/P1.
4. **Budget:** wall-clock, rounds and spend ceiling. Real charges, emails to real people,
   production data changes and merges are owner-gated: prepare them, then ask once.

## Roles

| Lane | Who | Does | Never |
|---|---|---|---|
| A, builder/tester | Claude Code | Discovers, maps, tests, fixes, writes regression tests | Signs off its own work |
| B, independent verifier | The second lane the release gate currently accepts (Cursor or Codex; read the repo's CLAUDE.md "Review lane"; a founder instruction in the session wins) | Re-runs the matrix from a fresh clone, challenges every PASS, files its own findings | Reads lane A's conclusions before forming its own |
| Owner | The founder | Approves irreversible actions, real charges, external messages, merges | Is asked for anything an agent can find or do itself |

A journey is PROVEN only when lane A and lane B both pass it independently, each with
its own evidence. A disagreement is settled by a reproducible test, never by argument.

## 1. DISCOVER: inventory everything

From the code, not memory:

- **Pages and routes:** every app route, API route and server action.
- **Features:** every button, form and workflow.
- **Users and integrations:** every user role and plan tier; every integration
  (payments, email, storage, AI, accounting, CRM); every cron, queue and webhook.

Mark each item:

- **WORKS** (has evidence)
- **BROKEN**
- **PLACEHOLDER** (mock data, "coming soon", TODO)
- **ORPHANED** (nothing links to it)
- **DUPLICATED** (two ways to do the same thing that disagree)
- **DISCONNECTED** (saves data nobody reads, or reads data nobody writes)

Output: `inventory.csv` (id, type, path, role, status, evidence).

## 2. MAP: every journey from entry to completion

For each journey (e.g. visitor → sign-up → trial → first job → report → invoice → paid):

- Steps, the role at each step, and the data written and read at each handoff.
- What must be true before, during and after each interaction.
- The downstream consumers of every field: report, PDF, email, invoice, sync.

Output: `journeys.md` with one diagram per journey, and `coverage-matrix.csv`
(journey × step × role × device × input class → lane A result, lane B result, evidence links).

## 3. TEST: real browsers, real roles

- Playwright against a real running app: local first, then the authorised staging or
  production deployment with controlled test accounts.
- Every journey at 390, 768 and 1440 widths, for every applicable role.
- Input classes for every form:
  - valid
  - invalid
  - empty
  - boundary (lengths, numbers, dates, AU/NZ formats)
  - hostile (script tags, very long text, unicode)
  - duplicate submit
- Persistence: save → refresh → log out → log in → is the work still there and unchanged?
  Back button, second tab, interrupted network.
- Capture a screenshot and the trace for every pass and every fail.

## 4. VALIDATE CONNECTIVITY: follow the data

For each handoff, trace UI → API → database row → integration → final output:
report, PDF, email, invoice, billing event, webhook.

- **Database:** confirm with a direct read-only query, not just the UI.
- **Outbound effects:** use sandbox or test modes (payment test mode, email
  sandbox/catcher). Confirm each was received.
- **Silent failures:** look for swallowed errors, optimistic UI with no write behind
  it, queues that never drain, and webhooks that 200 but do nothing.

## 5. REMEDIATE: root cause, then lock it

- **Order:** fix root causes, not symptoms, worst first:
  revenue → safety and data loss → trust → friction.
- **Test first:** for every defect, write the failing regression test first, commit
  it, then fix. Tests are locked: a later agent may not weaken or delete them to
  make a change pass.
- **Re-test:** re-run the affected journey and every journey that depends on it.
- **Tickets:** record each defect and its fix against a Linear ticket (or the repo's
  queue). Include the reproduction, the evidence and the fix commit.

## 6. INDEPENDENT VALIDATION

- **Lane B starts fresh:** it gets the inventory and journeys only (no PASS
  verdicts). It runs the matrix itself from a fresh clone.
- **Recording verdicts:** every lane A/B disagreement becomes a row in
  `disagreements.md`, with a reproducible test that settles it.
- **Model provenance:** prove which model actually ran from the provider's response
  or the PR check, never from self-report.

## 7. PROVE COMPLETION

- **Matrix:** `coverage-matrix.csv` complete, with both lanes' results and evidence links.
- **Evidence:** `evidence/` holds screenshots, traces and test output; test results
  are committed.
- **Production:** confirm the deployed version matches the merged commit (health
  endpoint or deployment SHA). Then repeat the revenue journeys there with test
  accounts and safe data.
- **Founder scorecard:** one page with journeys proven ÷ total, defects found, fixed
  and open by severity, what changed, and what needs the founder's GO.
  Anything uncheckable is marked UNVERIFIED with the reason, and then investigated.

## Stop rules (from ten-x-ratchet)

Stop and hand off when one of these is true:

- **Done:** every journey is PROVEN by both lanes and there are 0 open P0/P1.
- **Plateau:** two rounds with no change in proven % or defects. Write the next
  three approaches.
- **Budget reached.**
- **Owner gate:** the next step is an irreversible action, a real charge, an
  external message or a merge. Prepare everything, then ask once in plain words.
- **Context:** the context window passes 55%. Write a handoff and resume in a fresh session.

## Repo adaptation

Read the repo's CLAUDE.md or AGENTS.md first. Its branch naming, PR rules, test
commands, review lane and owner gates override this skill.
