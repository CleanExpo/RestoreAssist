-- Gap sweep 17/12/2026, item 1: hire equipment on a job, unit by unit.
--
-- Additive only: one new table with its indexes and foreign keys. No existing
-- table or column is changed. Reverse: down.sql in this folder.
--
-- A unit records the visit that placed it and the visit that removed it, so
-- hire days per unit can be counted for every job type and offered as invoice
-- suggestions (never billed on their own).

-- CreateTable
CREATE TABLE "SiteEquipmentUnit" (
    "id" TEXT NOT NULL,
    "inspectionId" TEXT NOT NULL,
    "unitLabel" TEXT NOT NULL,
    "equipmentType" TEXT NOT NULL,
    "placedVisitId" TEXT NOT NULL,
    "placedAt" TIMESTAMP(3) NOT NULL,
    "placedById" TEXT,
    "removedVisitId" TEXT,
    "removedAt" TIMESTAMP(3),
    "removedById" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "SiteEquipmentUnit_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "SiteEquipmentUnit_inspectionId_removedAt_idx" ON "SiteEquipmentUnit"("inspectionId", "removedAt");

-- CreateIndex
CREATE INDEX "SiteEquipmentUnit_placedVisitId_idx" ON "SiteEquipmentUnit"("placedVisitId");

-- CreateIndex
CREATE INDEX "SiteEquipmentUnit_removedVisitId_idx" ON "SiteEquipmentUnit"("removedVisitId");

-- CreateIndex
CREATE INDEX "SiteEquipmentUnit_placedById_idx" ON "SiteEquipmentUnit"("placedById");

-- CreateIndex
CREATE INDEX "SiteEquipmentUnit_removedById_idx" ON "SiteEquipmentUnit"("removedById");

-- AddForeignKey
ALTER TABLE "SiteEquipmentUnit" ADD CONSTRAINT "SiteEquipmentUnit_inspectionId_fkey" FOREIGN KEY ("inspectionId") REFERENCES "Inspection"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "SiteEquipmentUnit" ADD CONSTRAINT "SiteEquipmentUnit_placedVisitId_fkey" FOREIGN KEY ("placedVisitId") REFERENCES "SiteVisit"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "SiteEquipmentUnit" ADD CONSTRAINT "SiteEquipmentUnit_placedById_fkey" FOREIGN KEY ("placedById") REFERENCES "User"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "SiteEquipmentUnit" ADD CONSTRAINT "SiteEquipmentUnit_removedVisitId_fkey" FOREIGN KEY ("removedVisitId") REFERENCES "SiteVisit"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "SiteEquipmentUnit" ADD CONSTRAINT "SiteEquipmentUnit_removedById_fkey" FOREIGN KEY ("removedById") REFERENCES "User"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- Default-deny for the Supabase API roles, as every tenant table has; the app
-- reaches this table through Prisma as the table owner.
ALTER TABLE "SiteEquipmentUnit" ENABLE ROW LEVEL SECURITY;
