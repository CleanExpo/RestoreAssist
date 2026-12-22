# Coverage matrix, RestoreAssist production, round 2, 22/12/2026

Commit `11f8789178330e024ad407525eaf901599d9ad73`. Devices: desktop, tablet, phone. The same data in machine form: `coverage-matrix.json`.

## What was run

| Row | Role | Expected | Lane A (Claude) | Lane B (Cursor) | Defect |
|---|---|---|---|---|---|
| J1a | visitor | Pricing leads to a working sign-up form, which survives a refresh | PASS | NOT RUN (queued) | - |
| J1b | visitor | Sign-up refuses a bad email, mismatched passwords and a short password, and sends nothing | PASS | NOT RUN (queued) | - |
| J1c | visitor (NZ) | Pricing and sign-up can be switched to New Zealand | FAIL | NOT RUN (queued) | D-10 |
| J1d | visitor | The trial promises 10 report credits | FAIL | NOT RUN (queued) | D-01 |
| J1e | visitor | Password reset refuses a bad email, and a request that cannot reach the server never says a code was sent | PASS | NOT RUN (queued) | - |
| J1f | visitor | Sign-up that cannot reach the server says so and keeps the name and email | PASS | NOT RUN (queued) | - |
| J1g | visitor | Every page in the sitemap, and every internal link on the main pages, opens | PASS | NOT RUN (queued) | - |
| J1h | visitor | Home, pricing, sign-up, log-in, reset and contact have no serious accessibility fault or console error | FAIL | NOT RUN (queued) | D-13, D-15, D-16 |
| J2a | visitor | Google sign-up is offered on sign-up and log-in, and the live site has it set up | PASS | NOT RUN (queued) | - |
| J3a | visitor | Signed-in pages send a signed-out visitor to log in and keep the way back | PASS | NOT RUN (queued) | - |
| J3b | visitor | Job booking and clients ask for a log-in, keep the way back, and refuse their data | PASS | NOT RUN (queued) | - |
| J4a | visitor | Field and media pages ask for a log-in, and jobs and notifications refuse their data | PASS | NOT RUN (queued) | - |
| J5a | visitor | New report asks for a log-in, and the reports data is refused | PASS | NOT RUN (queued) | - |
| J6a | visitor | New invoice and quote ask for a log-in, and the invoice data is refused | PASS | NOT RUN (queued) | - |
| J7a | visitor | Invoice payments asks for a log-in, and the invoice data is refused | PASS | NOT RUN (queued) | - |
| J8a | visitor | The subscribe page asks a signed-out visitor to log in, then returns to the plan | PASS | NOT RUN (queued) | - |
| J9a | visitor | Add-ons asks for a log-in, and the subscription data is refused | PASS | NOT RUN (queued) | - |
| J10 | client | Sign, capture, invite, invoice and portal links that were never issued are refused, show no form and are hidden from search | PASS | NOT RUN (queued) | - |
| J10z | client | The client invoice page does not show the RestoreAssist sales assistant | FAIL | NOT RUN (queued) | D-09 |

## Journeys

No journey is LIVE AND PROVEN. The rows above cover only what a signed-out person can do.

| Journey | Lane A | Not tested on production | Blocked by |
|---|---|---|---|
| J1 Visitor to sign-up, trial and dashboard | FAIL | creating the account, the welcome email, first sign-in, the dashboard | BLOCKED-EXTERNAL: owner steps: the owner log-in: Phill to add 'RestoreAssist audit owner' to 1Password |
| J2 Sign-up with Google or Apple gives the same trial | PARTIAL | completing a Google or Apple sign-up and comparing the trial | a Google and an Apple test account |
| J3 First job booked and given to a technician | PARTIAL | everything after sign-in | BLOCKED-EXTERNAL: owner steps: the owner log-in: Phill to add 'RestoreAssist audit owner' to 1Password; BLOCKED-EXTERNAL: technician steps: not authorised by Phill (owner only, 21/12) |
| J4 Site capture and moisture readings | PARTIAL | everything after sign-in | BLOCKED-EXTERNAL: owner steps: the owner log-in: Phill to add 'RestoreAssist audit owner' to 1Password; BLOCKED-EXTERNAL: technician and client steps: not authorised by Phill (owner only, 21/12) |
| J5 Report and PDF | PARTIAL | everything after sign-in | BLOCKED-EXTERNAL: owner steps: the owner log-in: Phill to add 'RestoreAssist audit owner' to 1Password |
| J6 Scope, estimate and invoice | PARTIAL | everything after sign-in | BLOCKED-EXTERNAL: owner steps: the owner log-in: Phill to add 'RestoreAssist audit owner' to 1Password |
| J7 Invoice sent, paid and job closed | PARTIAL | everything after sign-in | BLOCKED-EXTERNAL: owner steps: the owner log-in: Phill to add 'RestoreAssist audit owner' to 1Password; BLOCKED-EXTERNAL: client steps: not authorised by Phill (owner only, 21/12) |
| J8 Trial to paid licence, renewal and lapse | PARTIAL | checkout, renewal, failed payment, cancellation | BLOCKED-EXTERNAL: owner steps: the owner log-in: Phill to add 'RestoreAssist audit owner' to 1Password |
| J9 Add-on bought and feature unlocked | PARTIAL | everything after sign-in | BLOCKED-EXTERNAL: owner steps: the owner log-in: Phill to add 'RestoreAssist audit owner' to 1Password |
| J10 Links sent to clients and team members | FAIL | links that were really issued: signing, uploading, accepting, viewing an invoice or a job, paying from the job link (#2902) | BLOCKED-EXTERNAL: owner steps: the owner log-in: Phill to add 'RestoreAssist audit owner' to 1Password; BLOCKED-EXTERNAL: client and team member steps: not authorised by Phill (owner only, 21/12) |

## Defects

| ID | Severity | Ticket | Defect | Status | Found by | Fix in PR |
|---|---|---|---|---|---|---|
| D-01 | P1 | UNI-4179 | Trial promises 50 report credits; the ruling is 10 | open | both lanes, production | #2961 |
| D-02 | P1 | RA-9211 | A base licence cannot mark an invoice paid without the Payments add-on | open | round 1, code reading | #2961, #2912 |
| D-03 | P1 | UNI-4182 | Production safety guards look for Vercel; production is DigitalOcean | open | round 1, code reading | #2961 |
| D-04 | P2 | UNI-4183 | AI summaries and drafts use up trial report credits | open | round 1, code reading | none |
| D-05 | P2 | RA-8274 | An invoice email can carry a link that was never saved | open | round 1, code reading | #2961 |
| D-06 | P1 | RA-8956 | Customer pages still name IICRC S500:2021 | open | lane A, production | #2961, #2905 to #2910 |
| D-07 | P2 | UNI-4184 | Nothing links to the paid Job File Audit page | open | round 1, code reading | none |
| D-08 | P3 | UNI-4185 | /billing/success is an unused copy | open | round 1, code reading | none |
| D-09 | P3 | UNI-4181 | The sales assistant shows on the client invoice page | open | both lanes, production | #2961 |
| D-10 | P2 | UNI-4180 | No New Zealand option on pricing or sign-up | open | both lanes, production | none |
| D-11 | P3 | UNI-4148 | RULES.md rule 8 names a status that does not exist | fixed | round 1, code reading | #2957 |
| D-12 | P1 | UNI-4187 | Visit limits on signing links and sign-up may be shared between visitors (cause not proven) | open | lane B, production | none |
| D-13 | P3 | RA-8586 | Margot's button is named 'Open Margot' but holds other words, on wide screens | open | lane A, production, round 2 | none |
| D-14 | P2 | UNI-4244 | Account made but automatic log-in fails: the page says sign-up failed | open | lane A, production, round 2 | none |
| D-15 | P3 | UNI-4245 | The two pricing tables cannot be scrolled with a keyboard on tablet and phone | open | lane A, production, round 2 | none |
| D-16 | P3 | UNI-4246 | The trial line on sign-up is slightly too faint | open | lane A, production, round 2 | none |
