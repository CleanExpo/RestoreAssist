-- Payment terms per business, per client and per job (founder ruling 17/12/2026:
-- "There's no set way. It's their business, they choose how they set it up.").
-- Additive only: nullable columns, no change to existing rows. Not applied by
-- the agent; production migrations are owner-gated (RULES.md rule 29).
-- Client type is "clientKind" from 20261217230000_import_pricing_contracts (#2923).
ALTER TABLE "Client" ADD COLUMN "termsType" TEXT,
  ADD COLUMN "depositPercent" INTEGER,
  ADD COLUMN "netDays" INTEGER,
  ADD COLUMN "termsNote" VARCHAR(500);

ALTER TABLE "BusinessPaymentSettings" ADD COLUMN "termsType" TEXT,
  ADD COLUMN "depositPercent" INTEGER,
  ADD COLUMN "netDays" INTEGER,
  ADD COLUMN "termsNote" VARCHAR(500);

ALTER TABLE "Estimate" ADD COLUMN "termsType" TEXT,
  ADD COLUMN "depositPercent" INTEGER,
  ADD COLUMN "netDays" INTEGER,
  ADD COLUMN "termsNote" VARCHAR(500);

ALTER TABLE "Invoice" ADD COLUMN "depositForEstimateId" TEXT;
CREATE UNIQUE INDEX "Invoice_depositForEstimateId_key" ON "Invoice"("depositForEstimateId");
