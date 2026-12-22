# Coverage matrix, RestoreAssist production, 21/12/2026

Commit `5414ec6987779c408de9e03359f0df9d58a2d693`. Devices: desktop, tablet, phone. The same data in machine form: `coverage-matrix.json`.

## What was run

| Row | Role | Expected | Lane A (Claude) | Lane B (Cursor, grok-4.7-high) | Defect |
|---|---|---|---|---|---|
| J1a | visitor | Pricing leads to a working sign-up form, which survives a refresh | PASS | PASS | - |
| J1b | visitor | Sign-up refuses a bad email, mismatched passwords and a short password, and sends nothing | PASS | PASS | - |
| J1c | visitor (NZ) | Pricing and sign-up can be switched to New Zealand | FAIL | FAIL | D-10 |
| J1d | visitor | The trial promises 10 report credits | FAIL | FAIL | D-01 |
| J3a | visitor | Signed-in pages send a signed-out visitor to log in and keep the way back | PASS | PASS | - |
| J8a | visitor | The subscribe page asks a signed-out visitor to log in, then returns to the plan | PASS | PASS | - |
| J10 | client | Sign, capture, invite, invoice and portal links that were never issued are refused, show no form and are hidden from search | PASS | PASS | - |
| J10z | client | The client invoice page does not show the RestoreAssist sales assistant | FAIL | FAIL | D-09 |

## Journeys

A journey is LIVE AND PROVEN only when all of it is. The rows above cover the signed-out part.

| Journey | Status | Not tested on production |
|---|---|---|
| J1 Visitor to sign-up, trial and dashboard | FAIL: D-10, D-01 | creating the account, the welcome email, first sign-in, the dashboard |
| J2 Sign-up with Google or Apple gives the same trial | UNVERIFIED | everything |
| J3 First job booked and given to a technician | PARTIAL: signed-out part only | everything after sign-in |
| J4 Site capture and moisture readings | UNVERIFIED | everything |
| J5 Report and PDF | UNVERIFIED | everything |
| J6 Scope, estimate and invoice | UNVERIFIED | everything |
| J7 Invoice sent, paid and job closed | UNVERIFIED | everything |
| J8 Trial to paid licence, renewal and lapse | PARTIAL: signed-out part only | checkout, renewal, failed payment, cancellation |
| J9 Add-on bought and feature unlocked | UNVERIFIED | everything |
| J10 Links sent to clients and team members | FAIL: D-09 | links that were really issued: signing, uploading, accepting, viewing an invoice or a job |

## Defects

| ID | Severity | Ticket | Defect | Found by | Fix in PR |
|---|---|---|---|---|---|
| D-01 | P1 | UNI-4179 | Trial promises 50 report credits; the ruling is 10 | both lanes, production | #2961 |
| D-02 | P1 | RA-9211 | A base licence cannot mark an invoice paid without the Payments add-on | round 1, code reading | #2961, #2912 |
| D-03 | P1 | UNI-4182 | Production safety guards look for Vercel; production is DigitalOcean | round 1, code reading | #2961 |
| D-04 | P2 | UNI-4183 | AI summaries and drafts use up trial report credits | round 1, code reading | none |
| D-05 | P2 | RA-8274 | An invoice email can carry a link that was never saved | round 1, code reading | #2961 |
| D-06 | P1 | RA-8956 | Customer pages still name IICRC S500:2021 | lane A, production | #2961, #2905 to #2910 |
| D-07 | P2 | UNI-4184 | Nothing links to the paid Job File Audit page | round 1, code reading | none |
| D-08 | P3 | UNI-4185 | /billing/success is an unused copy | round 1, code reading | none |
| D-09 | P3 | UNI-4181 | The sales assistant shows on the client invoice page | both lanes, production | #2961 |
| D-10 | P2 | UNI-4180 | No New Zealand option on pricing or sign-up | both lanes, production | none |
| D-11 | P3 | UNI-4148 | RULES.md rule 8 names a status that does not exist | round 1, code reading | #2957 (this PR) |
| D-12 | P1 | UNI-4187 | Visit limits on signing links and sign-up may be shared between visitors (cause not proven) | lane B, production | none |
