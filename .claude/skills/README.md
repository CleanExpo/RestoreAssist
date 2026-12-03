# Claude / agent skills — RestoreAssist (active)

## Primary (use these)

**Router:** `.cursor/skills/restoreassist-program/SKILL.md`

Domain skills live in **`.cursor/skills/<name>/SKILL.md`** (12 domains + router).

## Cross-cutting (this directory)

| Skill | Use when |
|-------|----------|
| `ci-parity-verification/` | DB-gated tests, pre-PR |
| `data-source-ssot/` | Prisma config/pricing models |
| `external-contract-verification/` | Claims/export JSON contracts |
| `service-layer-architecture/` | New services / route thickness |
| `architectural-integrity-protocol/` | Cross-domain refactors |
| `rag-corpus-hygiene/` | Standards KB / RAG |
| `verification-controls/` | Lockfile / release bootstrap |
| `australian-context.md` | AU copy and locale |

## Deprecated

- All **`bmad-*`** skills → archived to `docs/archive/bmad-skills/` (not active).
- **`linear-task-processor.md`** → superseded by `.cursor/skills/program-linear-delivery/`.
- **`design-system/`** → still valid for token lookup; customer pages use
  `.cursor/skills/premium-visuals-spm-sda/`.