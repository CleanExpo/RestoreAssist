-- RA-8011 Slice A: the sales lead record for the CRM pipeline.
--
-- Additive only: two new enum types and one new table with its indexes,
-- foreign keys, row checks and row-level security. No existing table, column
-- or type is changed. Reverse: down.sql in this folder (owner-gated).
--
-- Ownership: a lead belongs to its client and nothing else. Tenancy reaches a
-- lead through "clientId", so a lead has no owner or workspace column to forge.
--   - "clientId" ON DELETE CASCADE: deleting a client (single, bulk, account
--     deletion, or a homeowner's destruction request) deletes its leads instead
--     of failing.
--   - "createdByUserId" ON DELETE SET NULL: deleting a staff account keeps the
--     business's leads.
--   - "inspectionId" ON DELETE SET NULL: deleting the job keeps the won lead;
--     WON with a null "inspectionId" means the job was later deleted.
--
-- Row checks: only a WON lead links a job; LOST always carries a reason and no
-- other stage does; text lengths are bounded.
--
-- A statement that cannot get its lock within 5 seconds fails instead of making
-- every query on "Client", "User" or "Inspection" queue behind it.

SET lock_timeout = '5s';

-- CreateEnum
CREATE TYPE "LeadStage" AS ENUM ('NEW', 'CONTACTED', 'INSPECTION_BOOKED', 'QUOTED', 'WON', 'LOST');

-- CreateEnum
CREATE TYPE "LeadSource" AS ENUM ('INSURER_WORK_ORDER', 'HIPAGES', 'WEB', 'EMAIL', 'PHONE', 'REFERRAL');

-- CreateTable
CREATE TABLE "Lead" (
    "id" TEXT NOT NULL,
    "clientId" TEXT NOT NULL,
    "createdByUserId" TEXT,
    "stage" "LeadStage" NOT NULL DEFAULT 'NEW',
    "source" "LeadSource" NOT NULL,
    "summary" TEXT NOT NULL,
    "notes" TEXT,
    "lostReason" TEXT,
    "inspectionId" TEXT,
    "stageChangedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "Lead_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "Lead_won_job_check" CHECK ("inspectionId" IS NULL OR "stage" = 'WON'),
    CONSTRAINT "Lead_lost_reason_check" CHECK (("stage" = 'LOST') = ("lostReason" IS NOT NULL)),
    CONSTRAINT "Lead_summary_check" CHECK (char_length("summary") BETWEEN 1 AND 500),
    CONSTRAINT "Lead_notes_check" CHECK ("notes" IS NULL OR char_length("notes") <= 5000),
    CONSTRAINT "Lead_lostReason_check" CHECK ("lostReason" IS NULL OR char_length("lostReason") BETWEEN 1 AND 500)
);

-- CreateIndex
CREATE UNIQUE INDEX "Lead_inspectionId_key" ON "Lead"("inspectionId");

-- CreateIndex
CREATE INDEX "Lead_clientId_stage_idx" ON "Lead"("clientId", "stage");

-- CreateIndex
CREATE INDEX "Lead_createdByUserId_idx" ON "Lead"("createdByUserId");

-- AddForeignKey
ALTER TABLE "Lead" ADD CONSTRAINT "Lead_clientId_fkey" FOREIGN KEY ("clientId") REFERENCES "Client"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Lead" ADD CONSTRAINT "Lead_createdByUserId_fkey" FOREIGN KEY ("createdByUserId") REFERENCES "User"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Lead" ADD CONSTRAINT "Lead_inspectionId_fkey" FOREIGN KEY ("inspectionId") REFERENCES "Inspection"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- Default-deny for the Supabase API roles, as every tenant table has; the app
-- reaches this table through Prisma as the table owner, so tenancy rests on
-- resolveLeadReach and resolveLeadWriteReach, not on this.
ALTER TABLE "Lead" ENABLE ROW LEVEL SECURITY;
