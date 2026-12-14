---
title: Restore runbook (production database)
owner: Phill McGurk
last_reviewed: 2026-12-14
status: DRAFT. The restore rehearsal has NOT been run. See "Rehearsal status".
---

# Restore runbook

How to get RestoreAssist's data back after the production database is damaged
or lost. Written 14/12/2026. Nothing in this document was checked against
production: no production system, dashboard or secret was read.

## 1. Which database production uses

**Conclusion: the DigitalOcean managed Postgres cluster named `db-restore-assit`.
The Supabase project `udooysjajglluvuxkijp` is stale and must not be backed up
or restored as if it were production.** Confidence: medium. It rests on repository
documents only, listed below. Phill can settle it in one look (founder check 1).

| Evidence | Says | Weight |
| --- | --- | --- |
| `docs/audits/client-data-loss-on-update-2026-12-01.md` section 2 | "Production is the DigitalOcean cluster `db-restore-assit`"; "Supabase `udooysjajglluvuxkijp` has been stale since 22/08/2026" | Strongest: a dated audit by a person, but it is prose, not a live reading |
| `CLAUDE.md` | "Merging to `main` deploys production. The DigitalOcean app auto-deploys on push to `main`" | Hosting is DigitalOcean |
| `docs/operations/DIGITALOCEAN-DEPLOY.md` | "restoreassist.app (App Platform + managed Postgres)"; `prisma migrate deploy` runs against the production `DATABASE_URL` | Consistent |
| `docs/runbooks/digitalocean-production-release.md` | Release job uses `EXPECTED_DIRECT_DATABASE_HOST`, `_NAME`, `_SCHEMA` as environment secrets | The release checks it is talking to the expected database; the values are secrets and were not read |
| `docs/architecture/RESTOREASSIST-DECISIONS.md` D-024 | The Vercel project is the sandbox and has its own sandbox database | Do not confuse it with production |
| `prisma/schema.prisma` comments, `docs/evidence/release-gate/FOUNDER-ACTIONS.md`, `docs/runbooks/ra-1807-schema-drift-repair.md` | Still name Supabase `udooysjajglluvuxkijp` as "prod" | Out of date. `ra-1807-schema-drift-repair.md` step 4 tells the reader to back up the Supabase dashboard: do not follow that step (RA-8759) |

Not read, on purpose: `.env*` files, `.do/app.yaml` (a secrets scanner refused the
read), and every secret value. The one thing that would turn "medium" into
"confirmed" is the host name in the DigitalOcean app's `DATABASE_URL`, which only
Phill's own account can show.

**Open question, not answered by the repository:** product photos and sketches
(buckets `evidence-optimised`, `sketch-media`) were documented on Supabase Storage
(`docs/operations/P0-1-PRIVATE-BUCKETS.md`). If that project is stale, where the
live evidence files sit, and how they are backed up, is UNVERIFIED. A database
restore does not bring files back. See founder check 4.

## 2. What a restore needs to protect

Row counts on these tables are compared after every restore
(`scripts/ops/lib/restore-tables.txt`): the migration ledger (`_prisma_migrations`),
`User`, `Organization`, `Client`, `Inspection`, `Report`, `Invoice`, `AuditLog`,
`CronJobRun`, `ProgressTransition` and `ProgressAttestation`. Rules 22 and 26 in
`.claude/RULES.md` make the last two append-only, so a restored copy with fewer of
their rows than the source has lost evidence. (The local rehearsal's seed leaves
those two empty, so it proves the tables restore, not their rows.)

## 3. Who may do what

Restoring into production, changing `DATABASE_URL` / `DIRECT_URL` and deleting a
cluster are owner-gated (`.claude/RULES.md` rules 29, 30, 32). An agent may
prepare, rehearse locally and verify. Phill performs the cutover.

## 4. Steps after a real loss

1. **Stop the bleeding.** If the app is writing into a damaged database, pause
   writes first (scale the app to zero in the DigitalOcean App Platform console)
   so nothing new is lost and nothing damaged is saved over a backup.
2. **Choose the restore point.** DigitalOcean console, Databases, `db-restore-assit`,
   Backups. Pick the latest point before the damage. (The retention length and
   whether point-in-time recovery is on are UNVERIFIED, founder check 2.)
3. **Restore into a NEW cluster, never over the damaged one.** Use the console's
   restore-to-new-cluster action. Keep the damaged cluster until the check in
   step 5 passes. A new cluster is new spend: Phill approves it (rule 31).
4. **Dump a copy and check it.** From Phill's own machine. Keep the password out of
   the command line (it shows in shell history and in the process list): export
   `PGHOST`, `PGPORT`, `PGUSER`, `PGDATABASE` and `PGSSLMODE=require`, set
   `PGPASSWORD` with `read -rs PGPASSWORD; export PGPASSWORD` (typed at a hidden
   prompt, copied from the password manager, never into chat), then run
   `pg_dump -Fc -f restored-copy.dump`, and `unset PGPASSWORD` afterwards. Then `bash scripts/ops/restore-check.sh restored-copy.dump` proves the dump
   restores cleanly into an empty database. Add `--expect counts.tsv` with the
   `table<TAB>count` lines read from the new cluster to compare counts.
   Treat the dump as customer data: keep it on an encrypted disk and delete it
   after the check (it holds names, addresses and claims).
5. **Compare with the damaged cluster** where it can still be read: the same
   counts on both. A restored count below the damaged one by more than the
   writes since the restore point needs explaining before cutover.
6. **Cut over (owner).** Set `DATABASE_URL` and `DIRECT_URL` in the DigitalOcean app to
   the new cluster and redeploy. Then update, in the same change, the GitHub
   `production` environment secrets `EXPECTED_DIRECT_DATABASE_HOST`, `_NAME`,
   `_SCHEMA`, `PRODUCTION_DIRECT_URL` and the repository secret `EXPECTED_DATABASE_FINGERPRINT`. If these
   are left on the old values, the release gate and `smoke-prod.yml` will go red
   against a healthy app, and the next release will refuse to run.
7. **Prove it.** `https://restoreassist.app/api/health` returns 200 with
   `database: ok`; run the smoke script in `docs/operations/PHILL-P0-SMOKE-SCRIPT.md`;
   open one recent job and confirm its photos and report load.
8. **Write down** the restore point, the times, the row counts and what was lost
   between the restore point and the damage. Anything lost may need telling to
   customers. Also open `docs/compliance/DATA-BREACH-RESPONSE.md`: personal data
   that was lost or exposed, not only stolen, can be a notifiable breach.

## 5. Rehearsal status

**Not run: UNPROVEN.** The scripts exist and are syntax-checked, but no restore has
been completed, and no row count has been compared, in this work.

What stopped it: on 14/12/2026 the agent's command guard (the "Supabase write
gate") refused every command that runs `prisma migrate`, `psql` with a write, or
`pg_restore`, even against a throwaway local container, because it cannot tell a
local container from a production database. The guard was not bypassed.

To run it, Phill (or any person at a normal terminal on a machine with Docker) runs
one command from the repository root, after `npm ci`:

```
bash scripts/ops/restore-rehearsal.sh
```

It builds a throwaway Postgres 16 container, applies every migration except the four
index-only ones that CI also skips (Supabase `CONCURRENTLY` syntax), loads the
synthetic rows in `scripts/ops/restore-rehearsal-seed.sql`, takes a `pg_dump`,
restores it into a second empty container, compares counts, then proves the check
can fail (a wrong count and a cut-short dump must each be refused). Output is saved
to `docs/operations/rehearsals/restore-rehearsal-latest.txt`; commit it. It never reads
`DATABASE_URL`, `.env` or a credential, and never contacts production.

Known risk until it has run: the seed rows list only the columns the Prisma
schema marks required. If a table has a database-level requirement the schema does
not show, the seed step stops with a clear error and the seed needs one more column.

## 6. Founder checks (a dashboard is needed)

Each takes a few minutes and cannot be done from the repository.

1. **Confirm the production database.** DigitalOcean, Apps, `restoreassist`, Settings,
   the `DATABASE_URL` variable: the host should start with the `db-restore-assit`
   cluster's name. Write down only the cluster name. Then confirm the Supabase
   project `udooysjajglluvuxkijp` is not receiving the app's writes (Supabase
   dashboard, Reports, API requests: flat since 22/08/2026).
2. **Backup schedule and point-in-time recovery.** DigitalOcean, Databases,
   `db-restore-assit`, Backups. Write down: the newest backup time, how many days
   are kept, and whether point-in-time recovery (restore to a chosen minute) is
   offered on this plan. If daily backups are the only protection, say so: a loss
   at 4pm can cost back to the last night's backup.
3. **One real restore test.** In the same Backups page, restore the newest backup
   into a new small cluster, run step 4 and 5 of section 4 against it, then delete
   the test cluster. This costs a few dollars of cluster time: approve it first (rule 31).
4. **Where evidence files live.** Which storage holds job photos and sketches today,
   and what keeps a second copy. Until answered, a database restore does not
   restore photos.
5. **Free external uptime monitor.** UptimeRobot or Better Stack (free plan): a check
   on `https://restoreassist.app/api/health` every 5 minutes, alert email to the
   same address as `CRON_ALERT_EMAIL`. This is the only thing that notices the whole
   app being down (section 7 of `docs/compliance/OBSERVABILITY-SETUP.md`). An agent may
   not create the account.
6. **Set `CRON_ALERT_EMAIL`** in the DigitalOcean app if it is not set. Without it
   the scheduler alarm and the health watch log "nobody was emailed" and send nothing.
