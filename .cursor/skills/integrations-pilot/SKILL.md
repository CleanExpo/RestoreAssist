---
name: integrations-pilot
description: >-
  Pilot-gated connectors: Xero, Ascora, ServiceM8/QBO flags, OAuth live probe,
  OneDrive, integration health. Use for integrations dashboard, sync, webhooks.
---

# Integrations — pilot-gated, honest scope

> **Golden rule:** Say in product and docs what each connector **is and is not**. Ascora = historical import + labour sync, not live CRM. Xactimate/ESX = partner-only (see runbook).

## Environment (test one pilot connector at a time)

| Connector | Vars |
|-----------|------|
| OAuth live probe | `INTEGRATIONS_OAUTH_PROBE=1` |
| Xero | `XERO_CLIENT_ID`, `XERO_CLIENT_SECRET` |
| ServiceM8 **or** QBO (one) | `NEXT_PUBLIC_SERVICEM8_ENABLED=1` **or** `NEXT_PUBLIC_QUICKBOOKS_ENABLED=1` + OAuth secrets |
| OneDrive | Microsoft app vars (existing `MICROSOFT_*`) |

Details: `WAVE-PILOT-RUNBOOKS.md` § W3–W4.

## Code paths

- `lib/integrations/oauth-live-probe.ts` → health route **OAuth Live Reachability**
- Zero connected integrations → **unverified** token check (not false pass)
- `lib/flags/one-crm-flags.ts` — cards hidden unless `NEXT_PUBLIC_*_ENABLED=1`

## Verify

```bash
npx --no-install vitest run --config config/vitest.config.js \
  lib/integrations/__tests__/oauth-live-probe.test.ts \
  app/api/integrations/health/__tests__/
```

## Pilot receipt (manual)

Xero golden path § W3-1 — connect, push invoice, `IntegrationSyncLog` SUCCESS + health screenshot.