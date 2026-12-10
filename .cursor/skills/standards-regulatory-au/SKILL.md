---
name: standards-regulatory-au
description: >-
  IICRC citations, regulatory registry, Australian English, marketing verbatim
  gates, RAG corpus hygiene. Use for standards KB, help copy, compliance text.
---

# Standards, regulatory & AU content

> **Golden rule:** IICRC references include **edition + section** (e.g. `S500:2021 §12`). No fabricated section numbers. Regulations need instrument, https source, `verifiedAt`.

## CI gates

```bash
npm run check:standards
npm run check:regulatory-registry
npm run check:au-english
# Tripwires (when enabled in workflow):
npm run check:no-verbatim
npm run check:marketing-verbatim
```

## RAG / AI grounding

- Load `rag-corpus-hygiene` when touching `data/`, standards chunks, or AI retrieval.
- Marketing content: zero verbatim licensed standards (`guardStandardOutput`).

## Cross-skill

- `australian-context` (`.claude/skills/australian-context.md`) for tone and locale.
- Evidence features citing S500 in pathway/scope → must match `scripts/data/*` corpus.