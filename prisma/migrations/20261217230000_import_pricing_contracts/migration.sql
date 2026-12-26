-- Agentic onboarding phase 1 (17/12/2026): import your pricing and contracts.
-- Additive only: one enum, nullable columns, one FK with ON DELETE SET NULL, one index.

CREATE TYPE "ClientKind" AS ENUM ('PRIVATE', 'COMMERCIAL', 'INSURER', 'OTHER');

ALTER TABLE "Client" ADD COLUMN "clientKind" "ClientKind";
ALTER TABLE "Client" ADD COLUMN "costLibraryId" TEXT;
ALTER TABLE "Client"
  ADD CONSTRAINT "Client_costLibraryId_fkey"
  FOREIGN KEY ("costLibraryId") REFERENCES "CostLibrary"("id") ON DELETE SET NULL ON UPDATE CASCADE;
CREATE INDEX "Client_costLibraryId_idx" ON "Client"("costLibraryId");

ALTER TABLE "CostLibrary" ADD COLUMN "contractRequirements" JSONB;

ALTER TABLE "CostItem" ADD COLUMN "code" TEXT;
ALTER TABLE "CostItem" ADD COLUMN "gstTreatment" TEXT;
ALTER TABLE "CostItem" ADD COLUMN "sourceRef" TEXT;
