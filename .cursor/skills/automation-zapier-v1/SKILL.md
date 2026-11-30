---
name: automation-zapier-v1
description: >-
  Read-only automation v1 API for Zapier/custom apps. Use for
  /api/automation/v1/inspections|clients, service key auth, polling.
---

# Automation v1 (Wave 4)

> **Golden rule:** v1 is **read-only poll**. Wrong `Bearer` when `ZAPIER_API_KEY` is set → **401** immediately — never fall through to cookie session.

## Environment

```bash
ZAPIER_API_KEY=<secret>
ZAPIER_ACT_AS_USER_ID=<manager-or-admin-user-id-with-org>
```

Header: `Authorization: Bearer <ZAPIER_API_KEY>`

## Routes

| Method | Path | Notes |
|--------|------|-------|
| GET | `/api/automation/v1/inspections` | optional `?since=` ISO8601 → 400 if invalid |
| GET | `/api/automation/v1/clients` | same |

Implementation: `lib/automation/v1-auth.ts`, rate limits on routes.

## Verify

```bash
npx --no-install vitest run --config config/vitest.config.js \
  lib/automation/__tests__/v1-auth.test.ts \
  lib/api/__tests__/parse-iso-query.test.ts
```

## Pilot doc

`WAVE-PILOT-RUNBOOKS.md` § W4-4 — custom Zapier app first; marketplace listing post-pilot.