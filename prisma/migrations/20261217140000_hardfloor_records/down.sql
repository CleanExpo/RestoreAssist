-- Reverse of 20261217140000_hardfloor_records. Owner-gated (RULES.md 29).
-- DISCARDS every Hard Floor record and visit. Revert the code that writes these
-- tables first, count the rows, export them and get the owner's approval if not zero.

BEGIN;

SET LOCAL lock_timeout = '5s';

ALTER TABLE IF EXISTS "HardFloorVisit" DROP CONSTRAINT IF EXISTS "HardFloorVisit_recordId_fkey";
ALTER TABLE IF EXISTS "HardFloorRecord" DROP CONSTRAINT IF EXISTS "HardFloorRecord_clientId_fkey";
ALTER TABLE IF EXISTS "HardFloorRecord" DROP CONSTRAINT IF EXISTS "HardFloorRecord_workspaceId_fkey";
DROP INDEX IF EXISTS "HardFloorVisit_recordId_visitNumber_key";
DROP INDEX IF EXISTS "HardFloorRecord_workspaceId_clientId_idx";
DROP TABLE IF EXISTS "HardFloorVisit";
DROP TABLE IF EXISTS "HardFloorRecord";
DROP TYPE IF EXISTS "HardFloorTraffic";
DELETE FROM "_prisma_migrations" WHERE "migration_name" = '20261217140000_hardfloor_records';

COMMIT;
