# Observability setup

**Tickets:** RA-1349 (original, written for Vercel); reconciled with the
DigitalOcean hosting on 14/12/2026.

## 1. Where production runs

This document used to describe a Vercel-only stack. That is wrong for
production. Per `CLAUDE.md` and decision D-024, **production is the DigitalOcean
App Platform app serving `https://restoreassist.app`; the Vercel project is the
sandbox.** Vercel Observability, Spans, Analytics and Agent therefore see sandbox
traffic only. Do not use them to answer "is production healthy".

What is common to both: the app writes errors to stderr as one `[error]` JSON line
(below). On DigitalOcean that is the app's runtime log; on Vercel it is the
function log.

## 2. How a server error is captured (shipped)

All through `reportError()` in `lib/observability.ts`: one line, prefix `[error]`,
JSON with `message`, `name`, `stack`, `timestamp` and context (`route`, `stage`,
`userId`, ...).

| Boundary | File | What it catches | Stage in the line |
| --- | --- | --- | --- |
| Uncaught route-handler and render errors | `instrumentation.ts` `onRequestError` | Anything a route throws that its own `try` does not catch | `onRequestError`, with `route`, `method`, `routeType`, `digest` |
| Rejected promise nobody awaited | `instrumentation.ts` `register()` via `installProcessErrorHandlers()` | Fire-and-forget work that fails (rule 13) | `unhandledRejection` |
| Exception that ends the process | same | The last line before a crash | `uncaughtException` |
| Failed scheduled job | `lib/cron/runner.ts` `runCronJob` | A failure of the job's own work, in addition to its `CronJobRun` row (a failure of the run claim itself, before the job starts, is thrown as before and is not reported here) | `cron-job`, with `job`, `durationMs` |
| Watch or scheduler could not start | `instrumentation.ts` | A broken monitor | `*-start` |
| Browser errors | `app/error.tsx`, `/api/observability/client-error` | Client exceptions | (client) |

URL secrets are scrubbed from every logged string (`scrubTokens()` in
`lib/observability.ts`: message, stack and context values, and the route): the segment
after each token route (every `[token]` folder under `app/`, page and API, including
`/portal/insurer`) becomes `[token]`, so does any 32-or-more-character opaque path
segment, and `?token=`-style query values are blanked. The browser error reporter
sends the path only, and the root error boundary (`app/global-error.tsx`, which may not
import the scrubber) sends no message, stack or path at all, only the error name and
digest. The receiving endpoint `app/api/observability/client-error/route.ts` still logs
what it is sent without scrubbing; it was out of scope here (another agent owns
`app/api/**`), so it should call `reportError()` instead: follow-up, owner needed. This is pattern-based: a secret in a shape these rules do not
recognise is not caught. Request bodies and headers are never logged.

Tests: `lib/__tests__/observability-boundary.test.ts`, and the failed-job case in
`lib/cron/__tests__/runner.test.ts`.

Routes that catch their own error and return 500 do not reach `onRequestError`;
they log with `console.error` themselves (see section 4). The boundary above is
what catches the rest.

## 3. How an outage reaches a person (shipped)

| Layer | Watches | Tells a person how | Time to notice | File |
| --- | --- | --- | --- | --- |
| Health watch | `https://restoreassist.app/api/health` from inside the live app: database down, 5xx, redirects, time-outs | **Email** to `CRON_ALERT_EMAIL` on the 2nd failed check in a row, reminder every 6 hours, one "recovered" email | The alert is sent within 10.5 minutes of the outage starting (two 5-minute checks plus two 15-second time-outs; proved on a simulated clock). Email delivery time and a restart of the app inside that window are not counted | `lib/ops/health-watch.ts` |
| Error alert digest | Every error passed to `reportError()`, including uncaught route errors via `onRequestError` | **Email** digest to `CRON_ALERT_EMAIL` (and a JSON post to `ERROR_ALERT_WEBHOOK_URL` when set), one line per kind of error with its count | At most 15 minutes after the error; one digest per window however many errors | `lib/ops/error-alert.ts` |
| Scheduler dead-man | Production jobs stopped running | Email to `CRON_ALERT_EMAIL`, recorded in `CronJobRun` | Silence threshold in `lib/cron/cron-slots.ts`, checked every 15 minutes | `lib/cron/scheduler-deadman.ts` |
| `Smoke - Production` workflow | The live site from outside GitHub's network, including user flows | One GitHub issue labelled `smoke-prod-red` per outage; GitHub's own failure notices | Scheduled every 15 minutes, but GitHub has started only a few of its scheduled runs on some days (D-033). Do not rely on it alone | `.github/workflows/smoke-prod.yml` |
| Free external monitor | The whole site from outside | Email | 5 minutes | **Not set up: founder item**, section 7 |

Both live-app emails need `CRON_ALERT_EMAIL` and the email provider configured. If
`CRON_ALERT_EMAIL` is unset the watch logs that nobody was emailed and sends nothing.

## 4. Findings, not fixed here: `console.*` outside the structured logger

Counted on 14/12/2026 with
`git grep -l -E "console\.(log|error|warn|info|debug)\(" -- '*.ts' '*.tsx'`
excluding tests and `scripts/`, `e2e/`, `tests/`, `tools/`:

- `app/` 248 files (170 of those files under `app/api/` call `console.error`)
- `lib/` 160 files
- `components/` 53 files
- `prisma/` 11, `packages/` 7, `mobile/`, `config/`, `docs/` 1 each

These reach the runtime log as free text, not the `[error]` line, so a log search for
`[error]` misses them. Moving them is a large change across `app/api/**` and
`lib/ai/**`, owned by other work; it needs a tracking ticket and an owner. The
shared boundary in section 2 was added so that the uncaught cases no longer depend
on each file doing it right.

## 5. What the user still needs to do (DigitalOcean)

1. **Read runtime logs:** DigitalOcean, Apps, `restoreassist`, Runtime Logs (or
   `doctl apps logs`). Filter for `[error]`.
2. **Log retention:** UNVERIFIED. How long App Platform keeps runtime logs, and whether
   a log forwarding destination is set, was not checked. If retention is short,
   forward to a free log service. Check in the console, Settings, Log Forwarding.
3. **DigitalOcean alerts:** Apps, Insights, Alerts: add CPU, memory and restart-count
   alerts to the same email. UNVERIFIED which already exist.
4. **Set `CRON_ALERT_EMAIL`** (section 3 depends on it).
5. **Add the free external monitor** (section 7).

## 6. Sandbox (Vercel)

Vercel Observability logs and Spans, BotID and Log Drains are configured in the
Vercel project dashboard. This applies to the sandbox only, not production. (The
earlier text also named Vercel Analytics; `app/__tests__/no-vercel-analytics.test.tsx`
forbids importing it, so it is not part of the stack.)

## 7. What nothing here can see

- **The whole app or instance being down.** The health watch and scheduler alarm run
  inside the app, so when the app is gone nothing sends mail. Only an outside check
  sees that. Free external monitor: UptimeRobot or Better Stack free plan, check
  `https://restoreassist.app/api/health` every 5 minutes, alert to the same address.
  Needs an account, so it is Phill's to create (`docs/operations/RESTORE-RUNBOOK.md`,
  founder checks).
- **The email provider refusing mail.** Both alarms only log that the send failed.
- **A restart during an outage.** The health watch keeps its count in memory (it must
  work when the database is down), so a restart resets the count and delays the
  alert by at most one check.
- **A degraded-but-200 health answer** (a recommended environment variable missing)
  is not an outage and is not emailed.

## 8. Why not a paid error tracker

Unchanged: no new vendor, DPA or billing surface for launch. Revisit after the first
100 paying customers, or sooner if section 4's free-text logs make incidents hard to
read.
