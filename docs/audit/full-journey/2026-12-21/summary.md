# RestoreAssist full journey audit: summary, 21/12/2026

**0 of 10 journeys are LIVE AND PROVEN. RestoreAssist is not signed off.** The baseline was also 0 of 10.

Sign-off gate: `signoff_gate.py exit 1` (not proven). The gate is in the `full-journey-audit` skill (CleanExpo/skills-library,
PR #474), not in this repository: `python3 <skill folder>/scripts/signoff_gate.py coverage-matrix.json`. The separate
`check_evidence.py` here only proves that the matrix matches the test reports.

## What was tested

- The live site at commit `5414ec69`, on desktop, tablet and phone, by Claude and separately by Cursor (grok-4.7-high).
- Only what someone can do without logging in. No account, email or payment was made.
- Eight checks. Both testers got the same result on every one: five pass, three fail.

**Working:** getting from pricing to the sign-up form, sign-up refusing bad details, signed-in pages asking for a login,
the subscribe page asking for a login, and made-up client links being refused.

**Failing:**

- The trial promises 50 report credits. The founder ruling is 10. (UNI-4179, fix waiting in #2961)
- There is no New Zealand option on pricing or sign-up. (UNI-4180, no fix yet)
- The RestoreAssist sales assistant, Margot, shows on the invoice page a restorer sends to their client. (UNI-4181, fix
  waiting in #2961)

## Defects

12 open: 5 P1, 4 P2, 3 P3. None is fixed on the live site yet. The full list with tickets is in `coverage-matrix.md`. Seven
of the twelve come from reading code in round 1 and were not tested on the live site.

## What needs Phill

1. Name the accounts the audit may use on the live site: an owner, a technician and a client. Without them, six of the ten
   journeys cannot be tested there at all, and the other four only in part.
2. Merge #2961 once its review is done. It covers six of the twelve defects, including two of the three failures above.

## Biggest remaining risk

This audit has not shown that a customer can sign up, do a job, send an invoice and get paid on the live site.
