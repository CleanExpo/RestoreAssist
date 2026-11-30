# Can a client lose data when we ship an update? Audit, 01/12/2026

Asked by Phill, 01/12/2026: "We need to make sure clients are also not losing data when we are making updates."

Checked against `main` at `67fdfa86a`, which is also what production is running: the live `/api/health` reported `deploymentSha` `67fdfa86a…` on 01/12/2026, so merging to `main` does deploy.

## The short answer

Yes, today a client can lose data. The worst cases are not caused by the deploy itself. They are ordinary saves that delete more than they should.

1. **Worst:** on a draft job, pressing "Save draft" on the inspection form deletes every scope line on the job, including lines added on the Scope screen or by the equipment calculator. A fix is being built (RA-8756).
2. A migration that drops or renames a column would not be stopped by any check before it reaches production. A check exists but nothing runs it. A fix is being built (RA-8757).
3. Nobody has confirmed that production backups work or tried a restore. This needs Phill (RA-8759).
4. Two people editing the same job can overwrite each other's work without warning (RA-8763).

The phone apps' offline queues mostly hold up during a deploy. The gaps are a few duplicates and readings that can get stuck on the phone.

## How to read the tables

- **Protected**: something already stops it, and the evidence is named.
- **Open**: not stopped yet. Each one has a ticket. "Fix in draft PR" means the fix is built but not merged, so clients are not protected until Phill merges it.
- "Line ~N" means an investigator's reading that was not re-opened line by line. Lines without "~" were opened and read for this report.

## 1. Database migrations (changes to the database structure)

| Risk                                                                    | What could happen to a client                                                                          | Evidence                                                                                                                                                                                                                                                                                                                  | Status                                                          |
| ----------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------- |
| A destructive migration (DROP, RENAME, type change, DELETE) is merged   | A column of client data is deleted, and the old code breaks while it is still serving                  | `scripts/ci/migration-roundtrip.sh` `additive-only` detects these, but no workflow runs it (the only `.github` mention is a comment, `.github/workflows/pr-checks.yml:134`). The Migration merge gate compares folder names with production's ledger and never reads the SQL (`scripts/ci/lib/migration-merge-gate.mjs`). | Open: fix in draft PR, RA-8757                                  |
| Checks on a PR do not block the merge                                   | A red migration check can still be merged                                                              | Branch protection on `main` requires only `nexus/release-receipt` (read 01/12/2026). Making a check required is Phill's decision.                                                                                                                                                                                         | Open: owner action, RA-8760                                     |
| Migrations are applied by hand, before merge, while the old code serves | A bad migration hits live data before anyone reviews the merge; a part-failed apply is not rolled back | `scripts/ops/production-migrate-deploy.sh` runs `prisma migrate deploy` with no SQL check and no backup step. No "add first, remove later" rule exists in `.claude/RULES.md` or the decisions log.                                                                                                                        | Open: RA-8760 (related RA-7942)                                 |
| Code ships before its migration is applied                              | Screens error because a column is missing                                                              | The Migration merge gate stays red until production has the migration (RA-8529, `.github/workflows/migration-merge-gate.yml`).                                                                                                                                                                                            | Protected, if the gate is respected; it is not a required check |

History, for context: 2 of 256 past migrations deleted rows on purpose. `20260421010000` removed duplicate synced invoices after moving their payments to the kept copy. `20260418130000` rewrote unrecognised `ScopeVariation.authorisationSource` values to `INTERNAL_MANAGER`. Both were deliberate clean-ups, not accidents, but the second changed claim audit values without a record of the originals.

## 2. Backups and restore

| Risk                                                                                            | What could happen to a client                                                         | Evidence                                                                                                                                                                                                                                                                                                                 | Status                                 |
| ----------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | -------------------------------------- |
| Backups or point-in-time recovery may not be what we assume, and no restore has ever been tried | A damaged job may not be recoverable, or recovery takes days                          | Production is the DigitalOcean cluster `db-restore-assit`. This audit could not read its backup settings: the token for that account is held in another project's store, and reading it was refused. No restore test is recorded anywhere in the repo; `docs/PHASE_5_RUNBOOK.md:110` "Prod backup verified" is unticked. | Open: unverified, owner Phill, RA-8759 |
| The schema-repair runbook says to back up the wrong database                                    | Someone follows the runbook, backs up the stale Supabase copy, and has no real backup | `docs/runbooks/ra-1807-schema-drift-repair.md:68` names the Supabase dashboard. Supabase `udooysjajglluvuxkijp` has been stale since 22/08/2026.                                                                                                                                                                         | Open: RA-8759                          |

What Phill needs to do: open DigitalOcean, then Databases, then `db-restore-assit`, then Backups. Note the retention and point-in-time window, and agree one restore rehearsal into a separate new cluster. Nothing in this audit touched production data.

## 3. Deploy cut-over (the minutes while the server restarts)

Every merge to `main` restarts production. It runs one instance (`.do/app.yaml:20`), and DigitalOcean's switch-over order is not confirmed from here (RA-8769). So what matters is whether the phones keep and safely resend work that failed during the restart.

| Risk                                                     | What could happen to a client                                                                                               | Evidence                                                                                                                                                                                  | Status                   |
| -------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------ |
| Moisture or environmental reading saved during a restart | Kept on the phone and resent with the same key                                                                              | IndexedDB queue with `Idempotency-Key` (`components/inspection/MoistureReadingEntryForm.tsx` ~161-201, `lib/idempotency.ts`)                                                              | Protected                |
| Same reading stored twice                                | A duplicate reading skews the drying record                                                                                 | `app/api/inspections/[id]/moisture/route.ts:194-213` writes the reading and the audit row separately; per the investigation (not yet reproduced), the duplicate guard is cleared on error | Open: RA-8761            |
| Readings stuck on the phone                              | After 5 quick failed passes (easy during a restart) the readings are marked failed, and no screen can retry or discard them | `lib/nir-sync-queue.ts:1058` writes `nextAttemptAt` but nothing reads it; retry exists only in the sketch editor (`components/sketch/SketchEditorV2.tsx:1927`)                            | Open: RA-8762            |
| Sketch autosave fails                                    | Kept per floor and resent; "Saved" shows only after success                                                                 | `components/sketch/SketchEditorV2.tsx` ~1689-1734                                                                                                                                         | Protected                |
| Sketch save committed but its reply lost                 | Saving pauses with a false "changed somewhere else" until reload; nothing lost                                              | `components/sketch/SketchEditorV2.tsx` ~1458-1476, no idempotency on the sketch save route                                                                                                | Open: RA-8766            |
| Evidence photos                                          | Kept and resent; a success is confirmed against the photo list before the local copy is dropped                             | `lib/evidence-upload-queue.ts` ~444-566                                                                                                                                                   | Protected                |
| Offline claim capture                                    | Resent with a stable key, completed in the same transaction as the write                                                    | `lib/offline/claim-capture-queue.ts` ~219, `app/api/inspections/route.ts`                                                                                                                 | Protected                |
| Voice notes                                              | Paused for a manual retry; audio kept                                                                                       | `lib/voice-note-queue.ts` ~315-357                                                                                                                                                        | Protected (manual retry) |
| RoomPlan scan receipts                                   | Two replays arriving together can store a duplicate receipt                                                                 | Check-then-insert, no unique key (route ~68-83)                                                                                                                                           | Open: RA-8770            |
| Guided interview answers                                 | Saved to the phone, but never read back after a refresh, so a failed save plus a refresh loses them                         | `lib/interview/use-interview-autosave.ts`: `readLocalSnapshot` has no caller                                                                                                              | Open: RA-8767            |

## 4. Stale screens overwriting saved work

Two different problems:

- **Appears lost.** The data is safe on the server, but the screen hides it until refresh, so a technician may enter it again.
- **Actually lost.** An older copy is saved over newer data.

| Risk                                                                               | What could happen to a client                                                 | Evidence                                                                                                                                          | Status                                  |
| ---------------------------------------------------------------------------------- | ----------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------- |
| Report edit page saves a fixed description                                         | Every save replaces the report's description with "Initial Inspection Report" | `app/dashboard/reports/[id]/edit/page.tsx:176`                                                                                                    | Open: fix in draft PR, RA-8758          |
| Two editors on one job: contents list, draft invoice, report, restoration document | The later save silently replaces the other person's changes (actually lost)   | Whole-record saves with no version check, e.g. `app/api/inspections/[id]/contents-manifest/route.ts:249`                                          | Open: RA-8763                           |
| Unsaved typing in the job page's environment and classification forms              | Wiped when another action on the page reloads the job (actually lost)         | `app/dashboard/inspections/[id]/page.tsx` `fetchInspection` ~735-751                                                                              | Open: RA-8765                           |
| A just-saved reading, photo, variation or approval vanishes from view              | Appears lost; can lead to duplicates                                          | 8 screens apply whichever load answers last, e.g. `app/dashboard/inspections/[id]/page.tsx` ~720, `components/inspection/SiteVisitPanel.tsx` ~145 | Open: RA-8764 (shared fix with RA-8454) |
| Room observations panel                                                            | Same "appears lost" race                                                      | `components/inspection/RoomObservationsPanel.tsx`                                                                                                 | Open: fix in draft PR #2749, RA-8748    |
| Sketch edits overwritten by another device                                         | Refused with a revision check                                                 | `x-client-updated-at` and revision in `SketchEditorV2` and `app/api/inspections/[id]/sketches/route.ts`                                           | Protected                               |

## 5. Deletes that cascade (one delete removes linked evidence)

| Risk                                               | What could happen to a client                                                                                               | Evidence                                                                                                                                                           | Status                         |
| -------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ------------------------------ |
| Inspection "Save draft" deletes every scope line   | Scope lines from the Scope screen, equipment calculator or AI scope are deleted, with quantity, rate, clause and room links | `app/api/inspections/[id]/draft-snapshot/route.ts:631` deletes all; only three fields are recreated (`:765-778`). No other scope writer refuses a draft job.       | Open: fix in draft PR, RA-8756 |
| "Save draft" deletes areas added on another screen | The area and its room link are deleted                                                                                      | Same route, `:625-629`. Moisture readings already have the safe rule (`:598-621`, RA-7860).                                                                        | Open: fix in draft PR, RA-8756 |
| Deleting a sketch floor                            | Its evidence pins, hazard flags and manual drying log are deleted, with no evidence check (no screen calls it today)        | `prisma/schema.prisma:7541`, `:7573` (`onDelete: Cascade`); route `app/api/inspections/[id]/sketches/[sketchId]/route.ts` ~86                                      | Open: RA-8768                  |
| Every owner sketch save                            | Hazards and manual drying readings lose which wall they were on (not displayed yet)                                         | `prisma/schema.prisma:7543`, `:7575` (`onDelete: SetNull`); element rebuild in the sketch save route ~777-800                                                      | Open: RA-8768                  |
| Removing a sketch room that has evidence           | The room is detached, not deleted, so pins, readings and hazards keep their link                                            | `partitionStaleRooms()` in `lib/sketch/sync-room-graph.ts`; the six dependent relations are pinned to the schema by `lib/sketch/__tests__/room-dependents.test.ts` | Protected                      |
| Invoice and estimate lines on save                 | Rewritten only on a draft, under a row lock, in one transaction                                                             | `app/api/invoices/[id]/route.ts` ~459, `app/api/estimates/route.ts` ~262                                                                                           | Protected                      |

## What this audit did not cover

- Raw SQL deletes in application code: one search for them was refused by a local safety hook and was not repeated.
- The explicit delete buttons for inspections, reports, scopes, estimates and photos: their cascades are in the schema, but their guards were not read.
- The `mobile/` Expo app: marked dormant in `mobile/README.md`, so not shipped.
- Anything that needs DigitalOcean or production access: backups and the live app spec.

## Fixes in this round

Each fix is its own draft PR, Tier 1, with a guard test seen failing on the old code and a Codex review. None is merged. Merging is Phill's.

- RA-8756: draft save keeps scope lines and areas it did not load.
- RA-8757: PR check for destructive migration SQL.
- RA-8758: report edit page keeps the stored description.
