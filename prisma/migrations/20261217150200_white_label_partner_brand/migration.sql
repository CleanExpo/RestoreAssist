-- White-label phase 1: partner brand record and an optional link from Organization.
-- Additive only: a new table, a nullable column and an index. No existing row changes;
-- every organisation keeps resolving to RestoreAssist until a brand is linked.

CREATE TABLE "PartnerBrand" (
    "id" TEXT NOT NULL,
    "productName" TEXT NOT NULL,
    "logoUrl" TEXT,
    "primaryColor" TEXT,
    "supportEmail" TEXT,
    "senderName" TEXT,
    "assistantName" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "PartnerBrand_pkey" PRIMARY KEY ("id")
);

ALTER TABLE "Organization" ADD COLUMN "partnerBrandId" TEXT;

CREATE INDEX "Organization_partnerBrandId_idx" ON "Organization"("partnerBrandId");

ALTER TABLE "Organization" ADD CONSTRAINT "Organization_partnerBrandId_fkey"
    FOREIGN KEY ("partnerBrandId") REFERENCES "PartnerBrand"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- RLS (RA-6677 gate): default-deny for anon/authenticated roles; the app uses
-- the Prisma service role.
ALTER TABLE "PartnerBrand" ENABLE ROW LEVEL SECURITY;
