-- Reverse 20261217120000_meet_your_technician. Revert code first and export profiles and links
-- before owner-approved rollback. Both tables and their data will be lost.
BEGIN;
SET LOCAL lock_timeout = '5s';

ALTER TABLE IF EXISTS "TechnicianPublicProfile" DROP CONSTRAINT IF EXISTS "TechnicianPublicProfile_userId_fkey";
ALTER TABLE IF EXISTS "TechnicianPublicProfile" DROP CONSTRAINT IF EXISTS "TechnicianPublicProfile_photoApprovedById_fkey";
ALTER TABLE IF EXISTS "MeetTechnicianLink" DROP CONSTRAINT IF EXISTS "MeetTechnicianLink_inspectionId_fkey";
ALTER TABLE IF EXISTS "MeetTechnicianLink" DROP CONSTRAINT IF EXISTS "MeetTechnicianLink_technicianUserId_fkey";
ALTER TABLE IF EXISTS "MeetTechnicianLink" DROP CONSTRAINT IF EXISTS "MeetTechnicianLink_createdByUserId_fkey";

DROP INDEX IF EXISTS "TechnicianPublicProfile_userId_key";
DROP INDEX IF EXISTS "TechnicianPublicProfile_photoApprovedById_idx";
DROP INDEX IF EXISTS "MeetTechnicianLink_tokenHash_key";
DROP INDEX IF EXISTS "MeetTechnicianLink_inspectionId_idx";
DROP INDEX IF EXISTS "MeetTechnicianLink_technicianUserId_idx";
DROP INDEX IF EXISTS "MeetTechnicianLink_createdByUserId_idx";

DROP TABLE IF EXISTS "MeetTechnicianLink";
DROP TABLE IF EXISTS "TechnicianPublicProfile";
DELETE FROM "_prisma_migrations" WHERE "migration_name" = '20261217120000_meet_your_technician';
COMMIT;
