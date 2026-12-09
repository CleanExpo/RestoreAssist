-- Reverse of 20261207120000_ra_8011_lead_pipeline. Owner-gated (RULES.md 29).
--
-- This DISCARDS data: every lead, with its stage, source, notes and lost
-- reason. Run it only in this order:
--   0. If migration 20261208120000_ra_8011_lead_stage_history is applied, run
--      its down.sql first (after exporting its rows). "LeadStageHistory"
--      depends on "Lead" and "LeadStage", so this file refuses to run while it
--      exists, and changes nothing when it does.
--   1. Revert and deploy the application code that reads "Lead" (Slices C,
--      then B, then A).
--   2. Confirm /api/health "deploymentSha" no longer contains Slice B.
--   3. Count the rows in "Lead"; if it is not zero, export them first.
--   4. Run this file.
--
-- Drops exactly what the forward migration adds, in reverse dependency order:
-- three foreign keys, three indexes, the table (its checks and row-level
-- security go with it) and the two enum types. Last, it deletes this
-- migration's own row from the ledger, so /api/health/migrations stops
-- reporting a migration whose table no longer exists. Nothing that existed
-- before is touched.
--
-- One transaction: a statement that fails changes nothing (before Slice C1 this
-- file had none, and a failed drop left "Lead" without its foreign keys).
-- A statement that cannot get its lock within 5 seconds fails instead of making
-- every other query on those tables wait behind it. Every drop is IF EXISTS, so
-- the file can be run again after a failure.

BEGIN;

SET LOCAL lock_timeout = '5s';

ALTER TABLE IF EXISTS "Lead" DROP CONSTRAINT IF EXISTS "Lead_inspectionId_fkey";

ALTER TABLE IF EXISTS "Lead" DROP CONSTRAINT IF EXISTS "Lead_createdByUserId_fkey";

ALTER TABLE IF EXISTS "Lead" DROP CONSTRAINT IF EXISTS "Lead_clientId_fkey";

DROP INDEX IF EXISTS "Lead_createdByUserId_idx";

DROP INDEX IF EXISTS "Lead_clientId_stage_idx";

DROP INDEX IF EXISTS "Lead_inspectionId_key";

DROP TABLE IF EXISTS "Lead";

DROP TYPE IF EXISTS "LeadSource";

DROP TYPE IF EXISTS "LeadStage";

DELETE FROM "_prisma_migrations" WHERE "migration_name" = '20261207120000_ra_8011_lead_pipeline';

COMMIT;
