---
name: production-readiness-w6
description: >-
  Wave 6 production: audit export, rate limits, SLO on program-status, W6-4
  RLS/strict build roadmap, release gate. Use for production hardening and
  IMPLEMENTATION_ROADMAP phase 6.
---

# Production readiness (Wave 6+)

> **Golden rule:** W6-4 (**RLS + strict build**) remains **roadmap** until `docs/production-grade-implementation/IMPLEMENTATION_ROADMAP.md` phase 6 is explicitly executed — do not fake "done" in tracker.

## Shipped in program (verify, don't re-build)

- W6-1 org audit CSV + rate limit  
- W6-2 SLO targets on program-status  
- W6-3 invoice send rate limit  
- W6-5 `scripts/wave-program-verify.sh`  

## Hardening patterns (reuse)

- Shared ISO query validation (`parse-iso-query.ts`)
- Ops/integration metrics org-scoped
- Rate limits: audit export, program status, automation v1, invoice send

## Release gate

Before claiming production-ready slice:

```bash
node scripts/ci/check-release-bootstrap.mjs
# Full release evidence: docs/evidence/release-gate/
```

## Roadmap (W6-4)

- Supabase RLS hardening  
- CI build strictness  
- Signed audit archive retention  

Track in Linear; link IMPLEMENTATION_ROADMAP phase 6 in issue description.

## Cross-skill

- `verification-controls` — npm overrides / lock parity  
- `ops-leadership` — SLO harness + program-status