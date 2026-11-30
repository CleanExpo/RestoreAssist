# RA-8203 — Kalach DRC concierge (client + contractor)

**Linear:** [RA-8203](https://linear.app/unite-group/issue/RA-8203/kalach-drc-concierge-bot-in-product-assistant-so-clients-dont-need)  
**Status:** Implementation complete · merge/deploy pending  
**Pilot enablement:** see env table below + `OPENROUTER_API_KEY`

## Surfaces delivered

| Audience | UI | API | Corpus |
|----------|----|-----|--------|
| **Homeowners / client portal** | `PortalConcierge` on `ClientPortalShell` + signed-in `/portal` | `POST /api/portal/concierge/chat` | `lib/portal/client-help` |
| **Contractors (Kalach/DRC pilot)** | `ContractorConcierge` on `DashboardShell` (replaces `Chatbot` when flag on) | `POST /api/concierge/contractor/chat` | `lib/concierge/pilot-help` |

Both are read-only, conversation-validated, reply-finalized, rate-limited, and org/client-scoped.

## Contractor topics (RA-8203 ask)

- Job submit / inspections / field capture  
- Photos + moisture + N/A on dense screens  
- Client portal links (no Zoom)  
- Zoho CRM pilot (honest outbound scope)  
- Integrations health, Xero/Ascora pointers  
- Privacy / data residency (high level → support)  
- Escalation → `/dashboard/support`

## Configuration

| Variable | Surface |
|----------|---------|
| `CLIENT_CONCIERGE_ENABLED` + `NEXT_PUBLIC_CLIENT_CONCIERGE_ENABLED` | Client portal |
| `CONTRACTOR_CONCIERGE_ENABLED` + `NEXT_PUBLIC_CONTRACTOR_CONCIERGE_ENABLED` | Dashboard pilot |
| `OPENROUTER_API_KEY` | Platform model (both) |

## Verification

```bash
npm run test:unit -- --run lib/portal/concierge lib/concierge app/api/portal/concierge app/api/concierge
npm run type-check
npm run build
```

## QA hardening (summary)

See earlier sections in git history for client-portal QA matrix. Contractor path reuses `validateConciergeConversation`, separate `finalizeContractorConciergeReply`, and `buildContractorOrgContext` (integration providers + open job count only).

## Not in scope (explicit)

- Usage analytics events (recommend `portal.concierge.*` / `contractor.concierge.*` when analytics convention is fixed)  
- Streaming responses  
- Per-tenant custom corpora beyond org name in prompt  

## Production checklist

1. Enable four flags + `OPENROUTER_API_KEY` in staging  
2. Kalach pilot smoke: dashboard Concierge (Zoho question), client portal Help (expired link)  
3. CI green on merge branch  
4. Phil sign-off on Linear → **In review** → **Done** after staging