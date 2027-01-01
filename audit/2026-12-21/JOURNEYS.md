# Journeys: RestoreAssist (21/12/2026)

The ten journeys, with their steps, roles and handoffs, are mapped in PR #2957
(`audit/restoreassist/2026-12-21/journeys.md`, at `fea8e651`). This file names the cells this run
added and what each case must prove. Devices: desktop 1440, tablet 768, phone 390.

| Journey | Roles | happy | invalid | persistence | unexpected |
|---|---|---|---|---|---|
| J1 visitor to sign-up, trial, dashboard | visitor | pricing leads to a usable sign-up form | malformed email, short and mismatched password refused on the page; no successful `POST /api/auth/register` | blocked (account must survive log out and in) | |
| J2 sign-up parity | visitor | blocked (OAuth) | blocked | blocked | |
| J3 first job | owner, technician | blocked | blocked | blocked | |
| J4 site capture and readings | technician, client | blocked | blocked | blocked | |
| J5 report and PDF | owner | blocked | blocked | blocked | |
| J6 scope, estimate, invoice | owner, technician | blocked | blocked | blocked | |
| J7 invoice sent, paid, closed | owner, client | blocked | blocked | blocked | |
| J8 licence | owner | blocked | blocked | blocked | |
| J9 add-on | owner | blocked | blocked | blocked | |
| J10 token links | client | blocked (needs a stored token) | malformed `/sign` and `/invite` links say plainly the link is not valid, show no form, serve noindex | blocked | database unavailable: capture, invoice, sign, portal and invite links with well-formed tokens offer a retry and never say "invalid", "not found" or "ask for a new link" |

## Handoffs (connectivity ledger)

The runnable cells touch no stored data, so they carry no handoff rows. The J10 outage cell traces one
hop each: page, then its API (`/api/capture/[token]`, `/api/invoices/public/[token]`,
`/api/authority-forms/sign/[token]`, `/api/invites/[token]`), then the status code, then the words on
screen. Before this run the invoice and capture hops turned a 500 or 429 into "invalid link".

Tests: `e2e/journeys/visitor-and-link-journeys.spec.ts`, config `e2e/journeys/playwright.config.ts`
(three devices). The outage cell runs only with `AUDIT_OUTAGE=1`.
