# Archived BMAD skills (deprecated)

These skills were moved out of the active agent path on **2026-11-30** in favour of the
**RestoreAssist domain skill set** under `.cursor/skills/`.

**Do not load** archived BMAD personas for shipping work — they duplicate planning,
conflict with CI gates, and burn context.

## Use instead

1. Open `.cursor/skills/restoreassist-program/SKILL.md` — pick a domain skill.
2. Keep cross-cutting `.claude/skills/` only when referenced by that domain skill:
   `ci-parity-verification`, `data-source-ssot`, `external-contract-verification`,
   `service-layer-architecture`, `architectural-integrity-protocol`, `rag-corpus-hygiene`,
   `verification-controls`, `australian-context`.

## Restore archived copy

If you need a historical BMAD file, search this directory or git history under
`.claude/skills/bmad-*` before the archive commit.