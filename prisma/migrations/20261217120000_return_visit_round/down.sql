-- Reverse of 20261217120000_return_visit_round. Owner-gated (RULES.md 29).
--
-- Rolling back the return-visit round is reverting its code; run this only when
-- the tables themselves are the fault, because it DISCARDS data: every
-- monitoring point, every per-visit reason, and the point/visit link on
-- readings (the readings themselves stay). Order:
--   1. Revert and deploy the code that reads these tables.
--   2. Count rows in "MoisturePoint" and "SiteVisitPointOutcome"; if not zero,
--      export them first and get the owner's approval.
--   3. Run this file.
--
-- One transaction; every drop is IF EXISTS so it can be re-run after a failure.

BEGIN;

SET LOCAL lock_timeout = '5s';

ALTER TABLE IF EXISTS "MoistureReading" DROP CONSTRAINT IF EXISTS "MoistureReading_siteVisitId_fkey";
ALTER TABLE IF EXISTS "MoistureReading" DROP CONSTRAINT IF EXISTS "MoistureReading_pointId_fkey";
DROP INDEX IF EXISTS "MoistureReading_siteVisitId_idx";
DROP INDEX IF EXISTS "MoistureReading_pointId_recordedAt_idx";
ALTER TABLE IF EXISTS "MoistureReading" DROP COLUMN IF EXISTS "siteVisitId", DROP COLUMN IF EXISTS "pointId";

DROP TABLE IF EXISTS "SiteVisitPointOutcome";
DROP TABLE IF EXISTS "MoisturePoint";
DROP TYPE IF EXISTS "VisitPointOutcome";
DROP TYPE IF EXISTS "MoisturePointStatus";

DELETE FROM "_prisma_migrations" WHERE "migration_name" = '20261217120000_return_visit_round';

COMMIT;
