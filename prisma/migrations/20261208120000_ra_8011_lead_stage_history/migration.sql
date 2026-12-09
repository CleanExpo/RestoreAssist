-- RA-8011 Slice C1: one row per committed stage change of a sales lead.
--
-- Additive only: one new table with its indexes, foreign keys, a row check and
-- row-level security. No existing table, column or type is changed.
-- Reverse: down.sql in this folder (owner-gated). Rolling back the feature is
-- reverting the code; down.sql is only for a fault in this table itself.
--
-- OWNER-GATED: apply this before the code that writes it is merged. Production
-- build and start never run migrations, so merging first makes every stage move
-- fail. Once applied, this folder is frozen: a correction is a new migration.
--
-- Ownership: a history row belongs to its lead and reaches its tenant only
-- through "leadId", so it has no owner or workspace column to forge.
--   - "leadId" ON DELETE CASCADE: deleting a lead, or its client, deletes its
--     history (a working record, not evidence).
--   - "changedByUserId" ON DELETE SET NULL: deleting a staff account keeps the
--     business's history and drops only who made the move.
--
-- Row check: a row records a real change, so "fromStage" never equals "toStage".
--
-- A statement that cannot get its lock within 5 seconds fails instead of making
-- every query on "Lead" or "User" queue behind it. Adding the foreign keys takes
-- a brief SHARE ROW EXCLUSIVE lock on those two tables.

SET lock_timeout = '5s';

-- CreateTable
CREATE TABLE "LeadStageHistory" (
    "id" TEXT NOT NULL,
    "leadId" TEXT NOT NULL,
    "fromStage" "LeadStage" NOT NULL,
    "toStage" "LeadStage" NOT NULL,
    "changedByUserId" TEXT,
    "viaPlatformOperator" BOOLEAN NOT NULL DEFAULT false,
    "changedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "LeadStageHistory_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "LeadStageHistory_change_check" CHECK ("fromStage" <> "toStage")
);

-- CreateIndex
CREATE INDEX "LeadStageHistory_leadId_changedAt_idx" ON "LeadStageHistory"("leadId", "changedAt");

-- CreateIndex
CREATE INDEX "LeadStageHistory_changedByUserId_idx" ON "LeadStageHistory"("changedByUserId");

-- AddForeignKey
ALTER TABLE "LeadStageHistory" ADD CONSTRAINT "LeadStageHistory_leadId_fkey" FOREIGN KEY ("leadId") REFERENCES "Lead"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "LeadStageHistory" ADD CONSTRAINT "LeadStageHistory_changedByUserId_fkey" FOREIGN KEY ("changedByUserId") REFERENCES "User"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- Default-deny for the Supabase API roles, as every tenant table has; the app
-- reaches this table through Prisma as the table owner, so tenancy rests on
-- reading it only through a Lead filtered by resolveLeadReach, not on this.
ALTER TABLE "LeadStageHistory" ENABLE ROW LEVEL SECURITY;
