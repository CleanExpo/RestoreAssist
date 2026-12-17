-- Gap 3 (17/12/2026): consumables used and expense receipts on a job.
-- Additive only: two new tables.
CREATE TABLE "JobConsumableUsage" (
    "id" TEXT NOT NULL,
    "inspectionId" TEXT NOT NULL,
    "siteVisitId" TEXT,
    "name" VARCHAR(200) NOT NULL,
    "quantity" DOUBLE PRECISION NOT NULL,
    "unitRateCents" INTEGER,
    "recordedById" TEXT,
    "billedInvoiceId" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "JobConsumableUsage_pkey" PRIMARY KEY ("id")
);

CREATE TABLE "JobExpenseReceipt" (
    "id" TEXT NOT NULL,
    "inspectionId" TEXT NOT NULL,
    "siteVisitId" TEXT,
    "photoId" TEXT,
    "description" VARCHAR(300) NOT NULL,
    "supplier" VARCHAR(200),
    "amountCents" INTEGER NOT NULL,
    "gstIncluded" BOOLEAN NOT NULL DEFAULT true,
    "recordedById" TEXT,
    "billedInvoiceId" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "JobExpenseReceipt_pkey" PRIMARY KEY ("id")
);

CREATE INDEX "JobConsumableUsage_inspectionId_idx" ON "JobConsumableUsage"("inspectionId");
CREATE INDEX "JobConsumableUsage_siteVisitId_idx" ON "JobConsumableUsage"("siteVisitId");
CREATE INDEX "JobExpenseReceipt_inspectionId_idx" ON "JobExpenseReceipt"("inspectionId");
CREATE INDEX "JobExpenseReceipt_siteVisitId_idx" ON "JobExpenseReceipt"("siteVisitId");
CREATE INDEX "JobExpenseReceipt_photoId_idx" ON "JobExpenseReceipt"("photoId");

ALTER TABLE "JobConsumableUsage" ADD CONSTRAINT "JobConsumableUsage_inspectionId_fkey" FOREIGN KEY ("inspectionId") REFERENCES "Inspection"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "JobConsumableUsage" ADD CONSTRAINT "JobConsumableUsage_siteVisitId_fkey" FOREIGN KEY ("siteVisitId") REFERENCES "SiteVisit"("id") ON DELETE SET NULL ON UPDATE CASCADE;
ALTER TABLE "JobExpenseReceipt" ADD CONSTRAINT "JobExpenseReceipt_inspectionId_fkey" FOREIGN KEY ("inspectionId") REFERENCES "Inspection"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "JobExpenseReceipt" ADD CONSTRAINT "JobExpenseReceipt_siteVisitId_fkey" FOREIGN KEY ("siteVisitId") REFERENCES "SiteVisit"("id") ON DELETE SET NULL ON UPDATE CASCADE;
ALTER TABLE "JobExpenseReceipt" ADD CONSTRAINT "JobExpenseReceipt_photoId_fkey" FOREIGN KEY ("photoId") REFERENCES "InspectionPhoto"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- Same as every job table since RA-8498: RLS on, no policy, so only the
-- server's role (which bypasses RLS) can read or write these rows.
ALTER TABLE "JobConsumableUsage" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "JobExpenseReceipt" ENABLE ROW LEVEL SECURITY;
