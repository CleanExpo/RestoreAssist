---
name: prisma-ci-migrations
description: >-
  Prisma migrations, CONCURRENTLY pre-resolve parity, drift check, pgvector CI.
  Use when adding migrations or fixing P3009 / migrate deploy in PR checks.
---

# Prisma & CI migrations

> **Golden rule:** `CREATE INDEX CONCURRENTLY` migrations **cannot** run inside Prisma's transaction. They must appear in **all six** pre-resolve lists (RA-7502).

## Six copies (must stay identical)

1. `.github/workflows/pr-checks.yml` — `quality` job  
2. `.github/workflows/pr-checks.yml` — `unit-tests` job  
3. `.github/workflows/release-gate.yml`  
4. `.github/workflows/sketch-e2e.yml`  
5. `scripts/ci/test-with-db.sh`  
6. `scripts/ci/migration-roundtrip.sh`  

Detector:

```bash
node scripts/ci/check-migration-preresolve.mjs
```

## Local CI parity

```bash
npm run test:db          # ephemeral pgvector + migrate deploy + vitest
npm run test:parity --strict
```

## Drift gate (quality job)

After `migrate deploy` + `migrate status`:

```bash
node scripts/check-schema-drift.mjs
```

## Cross-skill

Always pair with `ci-parity-verification` when tests use `describe.skipIf(!process.env.DATABASE_URL)`.