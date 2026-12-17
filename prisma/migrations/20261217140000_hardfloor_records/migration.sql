-- Hard Floor add-on persistence: one record per client site, one row per visit.
--
-- Additive only: one new enum, two new tables with their indexes, foreign keys,
-- a row check and row-level security. No existing table, column or type is changed.
-- Reverse: down.sql in this folder (owner-gated).
--
-- OWNER-GATED (RULES.md 29): apply this before any code that writes these tables
-- is merged. This PR only reads them. Once applied, this folder is frozen.
--
-- Ownership:
--   - "workspaceId" ON DELETE CASCADE: deleting a workspace deletes its records.
--   - "clientId" ON DELETE CASCADE: the record belongs to the client.
--   - "recordId" ON DELETE CASCADE: visits belong to their record.
-- Row check: visit numbers start at 1.
--
-- A statement that cannot get its lock within 5 seconds fails instead of making
-- every query on "Workspace" or "Client" queue behind it.

SET lock_timeout = '5s';

-- CreateEnum
CREATE TYPE "HardFloorTraffic" AS ENUM ('high', 'medium', 'low');

-- CreateTable
CREATE TABLE "HardFloorRecord" (
    "id" TEXT NOT NULL,
    "workspaceId" TEXT NOT NULL,
    "clientId" TEXT NOT NULL,
    "siteLabel" TEXT NOT NULL,
    "traffic" "HardFloorTraffic" NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "HardFloorRecord_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "HardFloorVisit" (
    "id" TEXT NOT NULL,
    "recordId" TEXT NOT NULL,
    "visitNumber" INTEGER NOT NULL,
    "startedAt" TIMESTAMP(3) NOT NULL,
    "completedSteps" TEXT[] DEFAULT ARRAY[]::TEXT[],
    "captures" JSONB NOT NULL DEFAULT '{}',
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "HardFloorVisit_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "HardFloorVisit_visitNumber_check" CHECK ("visitNumber" >= 1)
);

-- CreateIndex
CREATE INDEX "HardFloorRecord_workspaceId_clientId_idx" ON "HardFloorRecord"("workspaceId", "clientId");

-- CreateIndex
CREATE UNIQUE INDEX "HardFloorVisit_recordId_visitNumber_key" ON "HardFloorVisit"("recordId", "visitNumber");

-- AddForeignKey
ALTER TABLE "HardFloorRecord" ADD CONSTRAINT "HardFloorRecord_workspaceId_fkey" FOREIGN KEY ("workspaceId") REFERENCES "Workspace"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "HardFloorRecord" ADD CONSTRAINT "HardFloorRecord_clientId_fkey" FOREIGN KEY ("clientId") REFERENCES "Client"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "HardFloorVisit" ADD CONSTRAINT "HardFloorVisit_recordId_fkey" FOREIGN KEY ("recordId") REFERENCES "HardFloorRecord"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- Default-deny for the Supabase API roles, as every tenant table has; the app
-- reaches these tables through Prisma as the table owner, filtered by workspace.
ALTER TABLE "HardFloorRecord" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "HardFloorVisit" ENABLE ROW LEVEL SECURITY;
