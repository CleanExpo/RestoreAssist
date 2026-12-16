-- Return-visit round, slice 1: permanent moisture-point identity.
--
-- Additive only: two enums, two new tables, and two new nullable columns on
-- "MoistureReading". No existing row, column or type is changed, and no
-- existing reading is rewritten (old readings keep pointId/siteVisitId NULL).
-- Reverse: down.sql in this folder (owner-gated).
--
-- OWNER-GATED (RULES.md 29): apply this before the code that reads it is
-- merged. That code checks monitoring points when a site visit is submitted,
-- so merging first makes every "Submit visit" fail. Once applied, this folder
-- is frozen: a correction is a new migration.
--
-- Ownership: a point belongs to its job ("inspectionId", ON DELETE CASCADE);
-- an outcome belongs to its visit and point (both CASCADE). A reading's
-- "pointId" is ON DELETE NO ACTION: points are closed, never deleted, and a
-- reading is retained for audit. Deleting a whole job still removes both,
-- because NO ACTION is checked at the end of the cascading statement.
--
-- A statement that cannot get its lock within 5 seconds fails instead of making
-- every query on "MoistureReading", "SiteVisit" or "Inspection" queue behind it.

SET lock_timeout = '5s';

-- CreateEnum
CREATE TYPE "MoisturePointStatus" AS ENUM ('ACTIVE', 'REMOVED', 'STOPPED');

-- CreateEnum
CREATE TYPE "VisitPointOutcome" AS ENUM ('NO_ACCESS', 'MATERIAL_REMOVED', 'DRY_STOPPED');

-- CreateTable
CREATE TABLE "MoisturePoint" (
    "id" TEXT NOT NULL,
    "inspectionId" TEXT NOT NULL,
    "room" TEXT NOT NULL,
    "position" TEXT,
    "material" TEXT NOT NULL,
    "dryTarget" DOUBLE PRECISION,
    "sketchRoomId" TEXT,
    "status" "MoisturePointStatus" NOT NULL DEFAULT 'ACTIVE',
    "createdInVisitId" TEXT,
    "closedInVisitId" TEXT,
    "createdById" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "MoisturePoint_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "SiteVisitPointOutcome" (
    "id" TEXT NOT NULL,
    "siteVisitId" TEXT NOT NULL,
    "pointId" TEXT NOT NULL,
    "outcome" "VisitPointOutcome" NOT NULL,
    "recordedById" TEXT,
    "clearedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "SiteVisitPointOutcome_pkey" PRIMARY KEY ("id")
);

-- AlterTable (nullable, no default: no table rewrite)
ALTER TABLE "MoistureReading" ADD COLUMN "pointId" TEXT,
ADD COLUMN "siteVisitId" TEXT;

-- CreateIndex
CREATE INDEX "MoisturePoint_inspectionId_status_idx" ON "MoisturePoint"("inspectionId", "status");
CREATE INDEX "MoisturePoint_sketchRoomId_idx" ON "MoisturePoint"("sketchRoomId");
CREATE INDEX "MoisturePoint_createdInVisitId_idx" ON "MoisturePoint"("createdInVisitId");
CREATE INDEX "MoisturePoint_closedInVisitId_idx" ON "MoisturePoint"("closedInVisitId");
CREATE UNIQUE INDEX "SiteVisitPointOutcome_siteVisitId_pointId_key" ON "SiteVisitPointOutcome"("siteVisitId", "pointId");
CREATE INDEX "SiteVisitPointOutcome_pointId_idx" ON "SiteVisitPointOutcome"("pointId");
-- New columns are all NULL. A plain build still reads the table once and
-- holds writes on "MoistureReading" while it does; check the row count first
-- (a few hundred thousand rows build in about a second). For a much larger
-- table, use the repo's concurrent companion pattern instead
-- (20260828213100_job_file_audit_intake_replay_guard_index).
CREATE INDEX "MoistureReading_pointId_recordedAt_idx" ON "MoistureReading"("pointId", "recordedAt");
CREATE INDEX "MoistureReading_siteVisitId_idx" ON "MoistureReading"("siteVisitId");

-- AddForeignKey
ALTER TABLE "MoisturePoint" ADD CONSTRAINT "MoisturePoint_inspectionId_fkey" FOREIGN KEY ("inspectionId") REFERENCES "Inspection"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "MoisturePoint" ADD CONSTRAINT "MoisturePoint_sketchRoomId_fkey" FOREIGN KEY ("sketchRoomId") REFERENCES "SketchRoom"("id") ON DELETE SET NULL ON UPDATE CASCADE;
ALTER TABLE "MoisturePoint" ADD CONSTRAINT "MoisturePoint_createdInVisitId_fkey" FOREIGN KEY ("createdInVisitId") REFERENCES "SiteVisit"("id") ON DELETE SET NULL ON UPDATE CASCADE;
ALTER TABLE "MoisturePoint" ADD CONSTRAINT "MoisturePoint_closedInVisitId_fkey" FOREIGN KEY ("closedInVisitId") REFERENCES "SiteVisit"("id") ON DELETE SET NULL ON UPDATE CASCADE;
ALTER TABLE "SiteVisitPointOutcome" ADD CONSTRAINT "SiteVisitPointOutcome_siteVisitId_fkey" FOREIGN KEY ("siteVisitId") REFERENCES "SiteVisit"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "SiteVisitPointOutcome" ADD CONSTRAINT "SiteVisitPointOutcome_pointId_fkey" FOREIGN KEY ("pointId") REFERENCES "MoisturePoint"("id") ON DELETE CASCADE ON UPDATE CASCADE;
-- On the live "MoistureReading" table: added NOT VALID (no scan, brief lock),
-- then validated, which reads the table without blocking writes.
ALTER TABLE "MoistureReading" ADD CONSTRAINT "MoistureReading_pointId_fkey" FOREIGN KEY ("pointId") REFERENCES "MoisturePoint"("id") ON DELETE NO ACTION ON UPDATE CASCADE NOT VALID;
ALTER TABLE "MoistureReading" ADD CONSTRAINT "MoistureReading_siteVisitId_fkey" FOREIGN KEY ("siteVisitId") REFERENCES "SiteVisit"("id") ON DELETE SET NULL ON UPDATE CASCADE NOT VALID;
ALTER TABLE "MoistureReading" VALIDATE CONSTRAINT "MoistureReading_pointId_fkey";
ALTER TABLE "MoistureReading" VALIDATE CONSTRAINT "MoistureReading_siteVisitId_fkey";

-- Default-deny for the Supabase API roles, as every tenant table has; the app
-- reaches these through Prisma as the table owner, so tenancy rests on reading
-- them only through a job the caller may reach.
ALTER TABLE "MoisturePoint" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "SiteVisitPointOutcome" ENABLE ROW LEVEL SECURITY;
