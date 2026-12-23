-- Founding Trial programme: end-of-trial notices, weekly feedback and the
-- route from feedback to the planning board.
--
-- Additive only: two new tables with indexes, foreign keys and row-level
-- security, and one new nullable, indexed column on "Feedback". Nothing
-- existing is changed.
-- Reverse: down.sql in this folder (owner-gated).
--
-- OWNER-GATED: apply this before the code that uses it is merged. Production
-- build and start never run migrations, so merging first makes every Founding
-- Trial grant fail. Once applied, this folder is frozen.
--
-- A statement that cannot get its lock within 5 seconds fails instead of making
-- every query on "Organization" or "Feedback" queue behind it.

SET lock_timeout = '5s';

-- AlterTable
ALTER TABLE "Feedback" ADD COLUMN "organizationId" TEXT;

-- CreateIndex
CREATE INDEX "Feedback_organizationId_createdAt_idx" ON "Feedback"("organizationId", "createdAt");

-- CreateTable
CREATE TABLE "FoundingTrialEnrolment" (
    "id" TEXT NOT NULL,
    "organizationId" TEXT NOT NULL,
    "startedAt" TIMESTAMP(3) NOT NULL,
    "silenceResetAt" TIMESTAMP(3),
    "feedbackPausedAt" TIMESTAMP(3),
    "emailsStoppedAt" TIMESTAMP(3),
    "finalWeekUntil" TIMESTAMP(3),
    "readyToCloseAt" TIMESTAMP(3),
    "founderToldAt" TIMESTAMP(3),
    "closedAt" TIMESTAMP(3),
    "closedPrior" JSONB,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "FoundingTrialEnrolment_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "FeedbackPlanningTicket" (
    "id" TEXT NOT NULL,
    "feedbackId" TEXT NOT NULL,
    "organizationId" TEXT NOT NULL,
    "trials" TEXT[],
    "toFile" BOOLEAN NOT NULL DEFAULT true,
    "linearIdentifier" TEXT,
    "linearUrl" TEXT,
    "filedAt" TIMESTAMP(3),
    "attempts" INTEGER NOT NULL DEFAULT 0,
    "lastError" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "FeedbackPlanningTicket_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "FoundingTrialEnrolment_organizationId_key" ON "FoundingTrialEnrolment"("organizationId");

-- CreateIndex
CREATE INDEX "FoundingTrialEnrolment_closedAt_idx" ON "FoundingTrialEnrolment"("closedAt");

-- CreateIndex
CREATE UNIQUE INDEX "FeedbackPlanningTicket_feedbackId_key" ON "FeedbackPlanningTicket"("feedbackId");

-- CreateIndex
CREATE INDEX "FeedbackPlanningTicket_filedAt_attempts_idx" ON "FeedbackPlanningTicket"("filedAt", "attempts");

-- CreateIndex
CREATE INDEX "FeedbackPlanningTicket_organizationId_idx" ON "FeedbackPlanningTicket"("organizationId");

-- CreateIndex
CREATE INDEX "FeedbackPlanningTicket_trials_idx" ON "FeedbackPlanningTicket" USING GIN ("trials");

-- AddForeignKey
ALTER TABLE "FoundingTrialEnrolment" ADD CONSTRAINT "FoundingTrialEnrolment_organizationId_fkey" FOREIGN KEY ("organizationId") REFERENCES "Organization"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "FeedbackPlanningTicket" ADD CONSTRAINT "FeedbackPlanningTicket_feedbackId_fkey" FOREIGN KEY ("feedbackId") REFERENCES "Feedback"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- Default-deny for the Supabase API roles, as every tenant table has. The app
-- reaches these through Prisma as the table owner.
ALTER TABLE "FoundingTrialEnrolment" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "FeedbackPlanningTicket" ENABLE ROW LEVEL SECURITY;
