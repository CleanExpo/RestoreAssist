---
name: restoreassist-program
description: >-
  Master router for RestoreAssist next-level skills. Use at the start of any
  non-trivial task: pick the domain skill below, follow its gates, then ship.
  Replaces the BMAD skill sprawl — do not load bmad-* archived skills.
---

# RestoreAssist — program skill router

**Golden rule:** One change → one **domain skill** → its **CI commands** must pass before you claim done.

## Domain map (load exactly one primary skill)

| Domain | Skill directory | Trigger |
|--------|-----------------|--------|
| Marketing / customer UI | `premium-visuals-spm-sda` | `app/(marketing)`, landing, pricing, public pages |
| Evidence & trust (RA-8184) | `evidence-trust-ra8184` | claim-type, submission-gate, capture time, report send |
| Field & NIR | `field-nir-capture` | pathway, drying, job hub, moisture/psych, capture |
| Tenancy, billing, API safety | `tenancy-billing-security` | auth, org scope, 402, rate limits, new `app/api/*` |
| Integrations (pilot) | `integrations-pilot` | Xero, Ascora, OAuth, sync, health, OneDrive |
| Exports & adjuster | `exports-adjuster-insurer` | CSV, claims contract, scope, Guidewire |
| Ops & leadership | `ops-leadership` | program-status, completeness inbox, audit export, SLO |
| Automation v1 / Zapier | `automation-zapier-v1` | `/api/automation/v1/*`, service keys |
| Prisma & CI DB | `prisma-ci-migrations` | `prisma/migrations`, CONCURRENTLY, drift |
| AU standards & copy | `standards-regulatory-au` | IICRC, regulatory registry, AU English, help copy |
| Linear & waves program | `program-linear-delivery` | wave-0…6, tracker, PR scope, pilot runbooks |
| Production (W6+) | `production-readiness-w6` | RLS roadmap, release gate, audit retention |
| Client + pilot concierge (RA-8203) | `concierge-ra8203` | portal/dashboard concierge, pilot-help |

## Cross-cutting skills (still in `.claude/skills/`)

Load when the domain skill says so:

- `ci-parity-verification` — DB-gated tests (`npm run test:parity`, `npm run test:db`)
- `data-source-ssot` — Prisma config/pricing dual tables
- `external-contract-verification` — insurer/export JSON contracts
- `service-layer-architecture` — thick routes / thin lib
- `architectural-integrity-protocol` — boundaries between domains
- `rag-corpus-hygiene` — standards KB grounding
- `verification-controls` — npm lock / override parity

## Program tracker

`docs/internal/planning/RESTOREASSIST-FULL-FUNCTIONALITY-PROGRAM.md` — update checkboxes when an epic merges.

Pilot runbooks: `docs/internal/planning/WAVE-PILOT-RUNBOOKS.md`.

## Deprecated

BMAD skills live under `docs/archive/bmad-skills/` — **do not invoke** for RestoreAssist delivery.