-- Reverse 20261219090000_technician_photo_approving_business. Revert code first.
-- The record of which business approved each photo will be lost.
-- Run this before the down.sql of 20261217120000_meet_your_technician.
BEGIN;
SET LOCAL lock_timeout = '5s';

ALTER TABLE IF EXISTS "TechnicianPublicProfile" DROP CONSTRAINT IF EXISTS "TechnicianPublicProfile_photoApprovedOrganizationId_fkey";
DROP INDEX IF EXISTS "TechnicianPublicProfile_photoApprovedOrganizationId_idx";
ALTER TABLE IF EXISTS "TechnicianPublicProfile" DROP COLUMN IF EXISTS "photoApprovedOrganizationId";
DELETE FROM "_prisma_migrations" WHERE "migration_name" = '20261219090000_technician_photo_approving_business';
COMMIT;
