-- Reverse of 20261208120000_ra_8011_lead_stage_history. Owner-gated (RULES.md 29).
--
-- Rolling back Slice C is reverting its code; this file is NOT part of that.
-- Run it only when the table itself is the fault, because it DISCARDS data:
-- every recorded stage move, which exists nowhere else. Order:
--   1. Revert and deploy the application code that writes "LeadStageHistory"
--      (Slice C).
--   2. Confirm /api/health "deploymentSha" no longer has the Slice C merge as an
--      ancestor (git merge-base --is-ancestor).
--   3. Count the rows in "LeadStageHistory"; if it is not zero, export them
--      first and get the owner's approval.
--   4. Run this file.
--
-- Drops exactly what the forward migration adds: two foreign keys, two indexes
-- and the table (its check and row-level security go with it). Last, it deletes
-- this migration's own row from the ledger, so /api/health/migrations does not
-- report a migration whose table no longer exists, and a later
-- `prisma migrate deploy` re-creates the table instead of skipping it.
--
-- One transaction: a statement that fails changes nothing. A statement that
-- cannot get its lock within 5 seconds fails instead of making every query on
-- "Lead" or "User" wait behind it. Every drop is IF EXISTS, so the file can be
-- run again after a failure.

BEGIN;

SET LOCAL lock_timeout = '5s';

ALTER TABLE IF EXISTS "LeadStageHistory" DROP CONSTRAINT IF EXISTS "LeadStageHistory_changedByUserId_fkey";

ALTER TABLE IF EXISTS "LeadStageHistory" DROP CONSTRAINT IF EXISTS "LeadStageHistory_leadId_fkey";

DROP INDEX IF EXISTS "LeadStageHistory_changedByUserId_idx";

DROP INDEX IF EXISTS "LeadStageHistory_leadId_changedAt_idx";

DROP TABLE IF EXISTS "LeadStageHistory";

DELETE FROM "_prisma_migrations" WHERE "migration_name" = '20261208120000_ra_8011_lead_stage_history';

COMMIT;
