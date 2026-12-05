---
name: concierge-ra8203
description: >-
  RA-8203 Kalach/DRC in-product concierge — client portal + contractor dashboard.
  Use when changing concierge APIs, pilot-help corpus, or env flags.
---

# RA-8203 concierge

## Surfaces

- Client: `lib/portal/concierge/*`, `PortalConcierge`, `CLIENT_CONCIERGE_*`
- Contractor: `lib/concierge/*`, `ContractorConcierge`, `CONTRACTOR_CONCIERGE_*`

## Verification

```bash
npm run test:unit -- --run lib/portal/concierge lib/concierge app/api/portal/concierge app/api/concierge
```

Spec: `docs/specs/RA-8203-client-portal-concierge.md`