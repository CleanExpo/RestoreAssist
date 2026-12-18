-- A technician photo approval belongs to the business that gave it. One new nullable column.
-- An approval saved before this has no business, so it counts as not approved until checked again.
-- Apply with 20261217120000_meet_your_technician, before deploying the feature.
SET lock_timeout = '5s';

ALTER TABLE "TechnicianPublicProfile" ADD COLUMN "photoApprovedOrganizationId" TEXT;
CREATE INDEX "TechnicianPublicProfile_photoApprovedOrganizationId_idx" ON "TechnicianPublicProfile"("photoApprovedOrganizationId");
ALTER TABLE "TechnicianPublicProfile" ADD CONSTRAINT "TechnicianPublicProfile_photoApprovedOrganizationId_fkey" FOREIGN KEY ("photoApprovedOrganizationId") REFERENCES "Organization"("id") ON DELETE SET NULL ON UPDATE CASCADE;
