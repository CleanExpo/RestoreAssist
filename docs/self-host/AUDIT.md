# Self-host audit: where RestoreAssist assumes the shared, central deployment

Founder ruling, 17/12/2026: every client runs RestoreAssist in their own account (their own
cloud server first; office computer and Google Drive storage later). No copies are hosted by
Phill. Clients pay their own hosting and AI keys; Phill's income is the licence.

This file maps every place the code assumes the shared deployment at `restoreassist.app`, as
found on `main` at `e276b2f` (17/12/2026). It is a map, not a fix list. **Blocker** means a
client copy cannot run its core job (sign in, capture, report) until it is resolved.

Search scope: `app/`, `lib/`, `components/`, `proxy.ts`, `instrumentation.ts`,
`next.config.mjs`, `capacitor.config.ts`, `vercel.json`, `.do/app.yaml`, `lib/env.ts`,
`.env.example`. Tests excluded. Counts are files, not lines.

## First: the existing per-business database ("tenant-DB") pilot

RestoreAssist already has a half-built way to keep each business's data in its own database.
It is a **read-shadow pilot**, switched off in production, and it is not the same thing as a
client's own copy of the whole app.

| Piece | Where | What it does today |
| --- | --- | --- |
| Workspace fields | `prisma/schema.prisma:6347-6356` `Workspace.tenantDbStatus` (`none` / `provisioning` / `ready` / `error` / `credential_error`), `tenantDbConnectionEnc` (AES-256-GCM via credential-vault), `tenantDbProvisionPhase` | Records whether a business has connected its own database, and its encrypted connection string |
| Onboarding route | `app/api/onboarding/database/route.ts:39` | Workspace owner submits their database connection string; validated, host allow-listed (`TENANT_DATABASE_HOST_ALLOWLIST`), encrypted, stored. Returns 503 unless `TENANT_DATABASE_PROVISIONING_ENABLED=true` (off in `.do/app.yaml`) |
| Provisioning worker | `lib/tenant/provision.ts`, `lib/tenant/provision-deps.ts`, cron `provision-tenant-db` | Tests the connection, applies the tenant schema's migrations to the tenant database only, marks the workspace `ready`; resumable by phase |
| Tenant data-plane schema | `prisma/tenant/schema.prisma` (own migration history, `20260701020000_init`) | **Only 2 models: `Inspection` and `UserRef`.** Single-tenant, no `workspaceId`; the database is the tenant boundary |
| Client cache | `lib/tenant/resolve-tenant-db.ts` | One Prisma client per workspace, LRU-capped, idle eviction |
| Shadow sync and parity | `lib/tenant/inspection-outbox.ts`, `lib/tenant/inspection-parity.ts` | Copies inspections to the tenant DB and checks the two sides match. Reads and writes still go to the shared database |

**Can a client copy reuse it?** Partly.

- **Reuse:** the design decision that matters most is already made and tested: per-tenant data
  has its own schema and migration history, with no cross-database foreign keys
  (`UserRef` mirror). The credential-vault encryption, the host allow-list and the resumable
  provisioning worker are reusable in the phase that lets a client point their copy at a
  database they already run.
- **Does not cover:** 2 of 221 models; the app, sign-in, photos, email and schedules still run
  on Phill's shared deployment. Data passes through and is mastered in the shared database.
  That is option B in the plan (shared app, client's own database), not the founder's ruling.

**What it changes about the install template:** nothing in the template itself. A full client
copy runs the **main** schema (`prisma/schema.prisma`) on its own database, so it is already
single-tenant by deployment and does not need the tenant split. The template therefore keeps
`TENANT_DATABASE_PROVISIONING_ENABLED=false` and runs the main schema's migrations. The tenant-DB
pilot stays relevant for one later case only: a client who wants the shared app but their own
database (not offered under the 17/12/2026 ruling).

## Already in the code: building blocks to reuse

| What | Where | Use for self-hosting |
| --- | --- | --- |
| Bring-your-own tenant database (pilot, off by default) | See the section above | Reuse its vault encryption, host allow-list and resumable worker for a client who points their copy at an existing database |
| Google Drive and OneDrive storage providers | `lib/storage/google-drive-provider.ts`, `lib/storage/onedrive-provider.ts` | Drive is a mirror only today; reads throw `NotImplemented` until "fully BYOK" mode lands. This is the starting point for the founder's Google Drive option |
| BYOK AI keys | `lib/ai/resolve-workspace-ai-key.ts` | Already client-owned; works unchanged in a client copy |
| Pinned production image | `Dockerfile`, `.do/app.yaml` | The same image runs in a client's account |

## Central-hosting assumptions

| # | Area | Where (file:line) | What a client copy needs instead | Blocker |
| --- | --- | --- | --- | --- |
| 1 | Database | `lib/env.ts:26` `DATABASE_URL` | The client's own Postgres (managed database in their account) | Yes, provided by the install template |
| 2 | Sign-in: Google OAuth required | `lib/env.ts:34-35`, `lib/auth.ts:123` | Either the client's own Google OAuth client, or make Google optional and use email + password (`CredentialsProvider`, `lib/auth.ts:157`) | **Yes**: `GOOGLE_CLIENT_ID/SECRET` are `required: true`; a non-technical owner cannot easily create an OAuth client |
| 3 | Android sign-in client id required | `lib/env.ts:232` | Optional in a self-hosted copy | **Yes** while marked required |
| 4 | Billing: Stripe webhook secret required | `lib/env.ts:60`, `lib/stripe.ts:40` | Subscription billing moves to the licence; Stripe only for the client's own invoice payments, optional | **Yes** while `STRIPE_WEBHOOK_SECRET` is required |
| 5 | Photo and evidence storage: Supabase buckets | `lib/supabase-server.ts:14-15`, `lib/storage/sign-stored-url.ts`, `lib/storage/dual-write.ts` | The client's own Supabase project, or an S3-compatible bucket (DigitalOcean Spaces) in their account | **Yes**: no storage, no photos |
| 6 | Logos and media: Cloudinary | `lib/media/cloudinary-asset-url.ts:9-12`, `app/api/storage/file/route.ts:36` (8 files) | Optional; serve from the client's own bucket | No (degrades) |
| 7 | Email: Mailtrap | `app/api/invoices/[id]/send/route.ts:101` (23 files mention mail settings) | The client's own email-sending key and verified sender domain | No for capture; yes for sending invoices and invites |
| 8 | Platform Anthropic key (internal features) | 13 files, e.g. `app/api/support/tickets/[id]/draft/route.ts:55`, `lib/ai/auto-classify.ts:163`, `lib/services/ai/extract-reading.ts`, `lib/cron/scout-agent.ts:308`, `app/api/webhooks/github/route.ts:57` | Client copies must never carry Phill's key: support drafting, scout, GitHub webhook and prompt optimiser are Phill's operations and are switched off; reading extraction and auto-classify must use the workspace's BYOK key | **Yes** for `extract-reading` and `auto-classify` (field capture) |
| 9 | Platform OpenRouter key (Margot admin) | `lib/ai/openrouter.ts:71` | Off in client copies; contractor Margot already uses BYOK | No |
| 10 | Platform AI endpoint `ai.restoreassist.app` (Gemma basic tier) | `lib/ai/restoreassist-ai-client.ts:34-35` | Off, or the client's own endpoint; BYOK covers reports | No |
| 11 | Hard-coded `https://restoreassist.app` fallbacks | 39 files, e.g. `app/api/auth/register/route.ts:25`, `app/api/invoices/[id]/checkout/route.ts:19`, `app/api/invoices/[id]/send/route.ts:147` | Every fallback must read the client's own URL (`NEXTAUTH_URL` / `NEXT_PUBLIC_APP_URL`), and fail closed when unset rather than point at Phill's site | **Yes**: a missing env var silently sends the client's links, emails and payment returns to Phill's site |
| 12 | Mobile app points at one server | `capacitor.config.ts:22` `server.url: "https://restoreassist.app"` | A per-company server address (QR code or sign-in redirect). **Phone browsers: done** (Settings, Connect a phone). The store apps still open `restoreassist.app` only | **Yes** for phones in the field |
| 13 | Scheduled jobs | `vercel.json` (27 cron paths), `app/api/cron/*` (33 routes), `lib/cron/production-schedule.ts` | A scheduler in the client's account calling the client's own `CRON_SECRET`; Phill's operations crons (scout, board meeting, content, video) off | No for capture; yes for reminders and drying monitoring |
| 14 | Phill's operations integrations | Linear, Telegram, Synthex, Hermes (14 files, e.g. `app/api/margot/chat/route.ts:189`, `app/api/cron/board-meeting/route.ts:13`) | Off in client copies | No |
| 15 | Content and video pipeline | HeyGen, YouTube, ElevenLabs (`lib/heygen/client.ts:12`) | Off; ElevenLabs voice can use the client's own key | No |
| 16 | Analytics | PostHog (`lib/analytics/track.ts:47`) | Off by default; never send client usage to Phill without opt-in | No |
| 17 | Firebase mobile auth | `lib/firebase.ts:20-31` | The client's own Firebase project, or off if email sign-in is used | No (optional) |
| 18 | Integration OAuth apps (Xero, QuickBooks, MYOB, Ascora, Google Drive) | `.env.example` client ids and secrets; `app/api/oauth/google-drive/start/route.ts:50` | Each OAuth app's redirect URL is registered to `restoreassist.app`; a client copy needs its own OAuth app registrations, or Phill runs a small redirect broker that holds no client data | No for capture; yes for accounting sync |
| 19 | Encryption keys | `lib/env.ts:116` `CREDENTIAL_ENCRYPTION_KEY`, `CLIENT_PORTAL_JWT_SECRET` (218) | Generated fresh per client copy at install; never shared between copies | Yes, generated by the template |

**Headline: 19 central-hosting assumptions; 9 are blockers** (1, 2, 3, 4, 5, 8, 11, 12, 19).
The template in `.do/deploy.template.yaml` covers 1 and 19 and supplies 5 through client-entered
values; 2, 3, 4, 8, 11 and 12 need code changes in later phases.

## Phase plan this audit feeds

1. **This PR:** the audit, the client install template, and the licence check (off unless
   `SELF_HOSTED=true`).
2. **Next:** make Google sign-in, Android client id and Stripe optional when `SELF_HOSTED=true`;
   route `extract-reading` and `auto-classify` through BYOK; replace hard-coded fallbacks with a
   single fail-closed `appUrl()`.
3. **Then:** per-company server address in the mobile app; client-side scheduler; storage on the
   client's own bucket or Google Drive (finishing the "fully BYOK" storage mode).
