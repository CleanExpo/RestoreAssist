# RA-8203 — Kalach DRC client portal concierge

**Linear:** [RA-8203](https://linear.app/unite-group/issue/RA-8203/kalach-drc-concierge-bot-in-product-assistant-so-clients-dont-need)  
**Status:** QA-hardened & locally verified (not deployed)

## QA hardening (2026-11-30)

| Issue | Severity | Fix | Verified |
|-------|----------|-----|----------|
| Signed-in account context never reached API (`credentials` only, JWT in `localStorage`) | **Critical** | `portalFetch()` attaches Bearer token | Unit route test + client-session contract |
| Client could inject fake assistant turns / corpus probes | **High** | `validateConciergeConversation()` | `validate-messages.test.ts`, route 400 test |
| Unbounded help corpus when query vague | **Medium** | Page-context default topics + max 4 articles | `grounding.test.ts` |
| Model could leak `/dashboard/*` or meta | **High** | `finalizeConciergeReply()` | `finalize-reply.test.ts` |
| `brandName` prompt injection | **Medium** | `sanitizeConciergeBrandName()` | `sanitize-brand.test.ts` |
| Invalid `helpArticleSlug` from client | **Low** | Resolve via `getClientHelpArticle()` only | Route test |
| No concierge on signed-in `/portal` account home | **High** | `ClientPortalAccountLayout` mounts concierge | Manual / code review |
| Poor error recovery, no retry, plain paths | **Medium** | Retry control, linkified `/portal/*`, footer Help/Recovery links | UX review |
| ESLint RA-7784 on raw `process.env` | **Low** | `feature-flags.ts` via `readEnv()` | ESLint pass |  
**Pilot enablement:** `CLIENT_CONCIERGE_ENABLED=true` + `NEXT_PUBLIC_CLIENT_CONCIERGE_ENABLED=true` + platform `OPENROUTER_API_KEY`

## 1. Before / after

| Area | Before | After |
|------|--------|-------|
| Client help | Static articles (`lib/portal/client-help.ts`) + UX shell | Same corpus, plus NL concierge grounded on that corpus only |
| Contractor AI | `/api/assistant/chat`, dashboard `Chatbot`, BYOK | Unchanged; concierge does not call these |
| Public Margot | `/api/margot/public-chat` | Unchanged |
| Client portal UI | Help, job links, login, recovery | Floating **Help concierge** on all `ClientPortalShell` surfaces |

## 2. Customer-facing behaviour

- Discoverable **Help** launcher (bottom-right) on client portal pages when `NEXT_PUBLIC_CLIENT_CONCIERGE_ENABLED=true`.
- Conversational UI with context-based suggested questions, loading/error states, and AU-plain copy.
- Answers are **read-only guidance**; the system prompt forbids claiming completed actions.
- Links stay on `/portal/*` paths from approved help.
- Escalation copy points to recovery (`/portal/recovery`) or the customer’s restoration contractor.

## 3. Architecture

- **API:** `POST /api/portal/concierge/chat` — feature-flagged, rate-limited (20 / 15 min / IP, memory), platform OpenRouter via `createMargotModel()` (same pattern as public Margot).
- **Grounding:** `buildConciergeHelpCorpus()` — `CLIENT_HELP_*` only; topic keyword retrieval; optional current article slug.
- **Context:** `pageContext` from shell + optional JWT via `authenticateClientRequest` → `buildClientAccountContext()` (report counts, pending approvals — no PII).
- **Prompt:** `buildConciergeSystemPrompt()` — anti-injection rules, no dashboard/Xero/subscription leakage.

## 4. Security & tenancy

- Route lives under `app/api/portal/` (public-token audit class — unauthenticated job-link users allowed; rate limit + no secrets in responses).
- Signed-in clients only get **their** `clientId` aggregates; no cross-tenant queries.
- No contractor workspace data, pricing, or inspections in corpus or DB reads.
- Dark by default: 404 when `CLIENT_CONCIERGE_ENABLED` ≠ `true`.

## 5. Database

No schema migrations.

## 6. Tests (executed)

```text
npm run test:unit -- --run lib/portal/concierge app/api/portal/concierge
→ 3 files, 11 tests, all passed
```

Coverage: corpus retrieval, page hints, account context scoping, route gating, system prompt boundaries, authenticated account summary.

## 7. Build / type-check

- Concierge files type-check clean after `ConciergeMessagePane` fix.
- Full `npm run type-check` may still report pre-existing issues elsewhere (e.g. `app/dashboard/inspections/page.tsx`).

## 8. Configuration

| Variable | Role |
|----------|------|
| `CLIENT_CONCIERGE_ENABLED` | Server gate (`true`) |
| `NEXT_PUBLIC_CLIENT_CONCIERGE_ENABLED` | Client UI (`true`) |
| `OPENROUTER_API_KEY` | Platform model (required for live replies) |

Documented in `.env.example` and `lib/env.ts`.

## 9. Analytics (not in v1)

Usage, resolution rate, escalation rate, and AI cost metrics are **not** instrumented yet; recommend portal analytics event `portal.concierge.message` when product analytics conventions are confirmed.

## 10. Limitations & follow-ups

- No streaming responses (single `generateText` round-trip).
- No per-org branding in system prompt (optional `brandName` hook exists but is not wired from org on job pages).
- Invoice-only surfaces: add `conciergeContext="portal.invoice"` when invoice public viewer uses `ClientPortalShell`.
- Kalach/DRC pilot: enable flags in staging; validate with SDA screenshots at 390/768/1440 when pilot is customer-visible.

## 11. Changed files (summary)

- `lib/portal/concierge/*` — types, grounding, prompt, account context, tests
- `app/api/portal/concierge/chat/route.ts` + tests
- `components/portal/PortalConcierge.tsx`, `ClientPortalShell.tsx`
- Portal pages: login, recovery, help, job, learn, not-ready, link-expired
- `.env.example`, `lib/env.ts`
- This spec

**Deployed:** No — requires explicit env enablement in target environment.