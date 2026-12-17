-- Address to layout (17/12/2026). Additive only.
CREATE TYPE "PropertyDataProvider" AS ENUM ('GEOSCAPE', 'LINZ');

CREATE TABLE "PropertyDataConnection" (
    "id" TEXT NOT NULL,
    "workspaceId" TEXT NOT NULL,
    "provider" "PropertyDataProvider" NOT NULL,
    "status" "ProviderConnectionStatus" NOT NULL DEFAULT 'ACTIVE',
    "encryptedCredentials" TEXT NOT NULL,
    "createdByUserId" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    CONSTRAINT "PropertyDataConnection_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX "PropertyDataConnection_workspaceId_provider_key" ON "PropertyDataConnection"("workspaceId", "provider");
CREATE INDEX "PropertyDataConnection_workspaceId_idx" ON "PropertyDataConnection"("workspaceId");
ALTER TABLE "PropertyDataConnection" ADD CONSTRAINT "PropertyDataConnection_workspaceId_fkey" FOREIGN KEY ("workspaceId") REFERENCES "Workspace"("id") ON DELETE CASCADE ON UPDATE CASCADE;

CREATE TABLE "InspectionPropertyOutline" (
    "id" TEXT NOT NULL,
    "inspectionId" TEXT NOT NULL,
    "source" TEXT NOT NULL,
    "sourceFeatureId" TEXT,
    "attribution" TEXT NOT NULL,
    "licence" TEXT NOT NULL,
    "label" TEXT NOT NULL,
    "outlineLonLat" JSONB NOT NULL,
    "outlineMetres" JSONB NOT NULL,
    "footprintAreaM2" DOUBLE PRECISION,
    "estimatedFloors" INTEGER,
    "roofHeightM" DOUBLE PRECISION,
    "eaveHeightM" DOUBLE PRECISION,
    "roofShape" TEXT,
    "queryLatitude" DOUBLE PRECISION NOT NULL,
    "queryLongitude" DOUBLE PRECISION NOT NULL,
    "geocodedBy" TEXT NOT NULL,
    "retrievedAt" TIMESTAMP(3) NOT NULL,
    "lookedUpByUserId" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    CONSTRAINT "InspectionPropertyOutline_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX "InspectionPropertyOutline_inspectionId_key" ON "InspectionPropertyOutline"("inspectionId");
ALTER TABLE "InspectionPropertyOutline" ADD CONSTRAINT "InspectionPropertyOutline_inspectionId_fkey" FOREIGN KEY ("inspectionId") REFERENCES "Inspection"("id") ON DELETE CASCADE ON UPDATE CASCADE;

CREATE TABLE "ClientPlanSubmission" (
    "id" TEXT NOT NULL,
    "inspectionId" TEXT NOT NULL,
    "portalAccountId" TEXT NOT NULL,
    "storagePath" TEXT NOT NULL,
    "contentSha256" TEXT NOT NULL,
    "mimeType" TEXT NOT NULL,
    "sizeBytes" INTEGER NOT NULL,
    "consentVersion" TEXT NOT NULL,
    "consentStatement" TEXT NOT NULL,
    "consentGivenByName" TEXT NOT NULL,
    "consentGivenAt" TIMESTAMP(3) NOT NULL,
    "usedAt" TIMESTAMP(3),
    "usedByUserId" TEXT,
    "underlayReferenceId" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "ClientPlanSubmission_pkey" PRIMARY KEY ("id")
);
CREATE INDEX "ClientPlanSubmission_inspectionId_idx" ON "ClientPlanSubmission"("inspectionId");
ALTER TABLE "ClientPlanSubmission" ADD CONSTRAINT "ClientPlanSubmission_inspectionId_fkey" FOREIGN KEY ("inspectionId") REFERENCES "Inspection"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- Server-only tables: read and written by authenticated server routes after
-- tenancy checks. RLS on with no policy keeps the anon key default-deny.
ALTER TABLE "PropertyDataConnection" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "InspectionPropertyOutline" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "ClientPlanSubmission" ENABLE ROW LEVEL SECURITY;
