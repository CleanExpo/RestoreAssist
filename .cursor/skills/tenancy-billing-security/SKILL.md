---
name: tenancy-billing-security
description: >-
  Multi-tenant safety: org scope, session auth, 402 subscription gates, rate
  limits, API route audit. Use for new routes, dashboards crossing orgs, or
  billing-touching APIs.
---

# Tenancy, billing & API security

> **Golden rule:** Every `app/api/**` route must pass `npm run audit:api`. Errors to the client use `apiErrorMessage` / `apiError` — never raw `body.error` in React state.

## Checklist for new routes

1. `getServerSession` + role/org check via existing helpers (`assert-tenancy`, `canManageAppointments`, etc.).
2. Queries scoped by `organizationId` where data is org-owned (not user-id-only for shared ops metrics).
3. `applyRateLimit` on abuse-prone exports and automation (see wave hardening patterns).
4. Wrong bearer on service-key paths → **401**, no session fallback (`lib/automation/v1-auth.ts` pattern).
5. Invalid `?since=` → **400** via `lib/api/parse-iso-query.ts`.

## Subscription (rule 8)

Allowlist `TRIAL | ACTIVE` (+ lifetime via `lifetimeAccess` + ACTIVE). CANCELED → **402** with renew CTA — never leak paid AI on canceled subs.

## Must run

```bash
npm run audit:api
npm run check:api-error-sinks
npm run type-check
```

## Cross-skill

- DB-gated auth tests → `ci-parity-verification`
- Pricing/config reads → `data-source-ssot`