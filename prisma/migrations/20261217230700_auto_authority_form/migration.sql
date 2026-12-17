-- Founder ruling 17/12/2026: automatic authority form, booking gate and
-- first-report release are each the business's choice. Additive only.

ALTER TABLE "Workspace"
  ADD COLUMN IF NOT EXISTS "autoSendAuthorityForm" BOOLEAN NOT NULL DEFAULT true,
  ADD COLUMN IF NOT EXISTS "authorityFormIncludeRates" BOOLEAN NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS "bookingRequiresSignedAuthority" BOOLEAN NOT NULL DEFAULT true,
  ADD COLUMN IF NOT EXISTS "bookingRequiresDeposit" BOOLEAN NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS "bookingDepositMode" TEXT,
  ADD COLUMN IF NOT EXISTS "bookingDepositCents" INTEGER,
  ADD COLUMN IF NOT EXISTS "bookingDepositPercent" INTEGER,
  ADD COLUMN IF NOT EXISTS "bookingOverrideRole" TEXT NOT NULL DEFAULT 'OWNER_OR_MANAGER',
  ADD COLUMN IF NOT EXISTS "firstReportRelease" TEXT NOT NULL DEFAULT 'NONE';

-- Existing businesses keep today's behaviour until their owner switches these
-- on: no client is emailed and no booking is refused because of this release.
-- New workspaces get the defaults above (send on, signature required).
UPDATE "Workspace" SET "autoSendAuthorityForm" = false, "bookingRequiresSignedAuthority" = false;

ALTER TABLE "Report" ADD COLUMN IF NOT EXISTS "skipAutoAuthorityForm" BOOLEAN NOT NULL DEFAULT false;
ALTER TABLE "AuthorityFormInstance" ADD COLUMN IF NOT EXISTS "ratesSummary" JSONB;

CREATE TABLE IF NOT EXISTS "AuthorityAutoSend" (
  "id" TEXT NOT NULL,
  "reportId" TEXT NOT NULL,
  "workspaceId" TEXT,
  "instanceId" TEXT,
  "signatureId" TEXT,
  "status" TEXT NOT NULL DEFAULT 'PENDING',
  "reason" TEXT,
  "sentAt" TIMESTAMP(3),
  "viewedAt" TIMESTAMP(3),
  "signedAt" TIMESTAMP(3),
  "lastReminderAt" TIMESTAMP(3),
  "reminderCount" INTEGER NOT NULL DEFAULT 0,
  "officeFlaggedAt" TIMESTAMP(3),
  "readyToBookNotifiedAt" TIMESTAMP(3),
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL,
  CONSTRAINT "AuthorityAutoSend_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX IF NOT EXISTS "AuthorityAutoSend_reportId_key" ON "AuthorityAutoSend"("reportId");
CREATE INDEX IF NOT EXISTS "AuthorityAutoSend_status_sentAt_idx" ON "AuthorityAutoSend"("status", "sentAt");
CREATE INDEX IF NOT EXISTS "AuthorityAutoSend_workspaceId_idx" ON "AuthorityAutoSend"("workspaceId");
DO $$ BEGIN
  ALTER TABLE "AuthorityAutoSend" ADD CONSTRAINT "AuthorityAutoSend_reportId_fkey"
    FOREIGN KEY ("reportId") REFERENCES "Report"("id") ON DELETE CASCADE ON UPDATE CASCADE;
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

-- RLS (RA-6677 gate): default-deny for anon/authenticated roles; the app uses
-- the Prisma service role.
ALTER TABLE "AuthorityAutoSend" ENABLE ROW LEVEL SECURITY;

-- Job communication chain of custody (append-only).
CREATE TABLE IF NOT EXISTS "JobCommsEvent" (
  "id" TEXT NOT NULL,
  "reportId" TEXT,
  "workspaceId" TEXT,
  "kind" TEXT NOT NULL,
  "channel" TEXT NOT NULL,
  "actorUserId" TEXT,
  "actorKind" TEXT NOT NULL,
  "summary" TEXT NOT NULL,
  "contentSha256" TEXT,
  "occurredAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "JobCommsEvent_pkey" PRIMARY KEY ("id")
);
CREATE INDEX IF NOT EXISTS "JobCommsEvent_reportId_occurredAt_idx" ON "JobCommsEvent"("reportId", "occurredAt");
CREATE INDEX IF NOT EXISTS "JobCommsEvent_workspaceId_idx" ON "JobCommsEvent"("workspaceId");
DO $$ BEGIN
  ALTER TABLE "JobCommsEvent" ADD CONSTRAINT "JobCommsEvent_reportId_fkey"
    FOREIGN KEY ("reportId") REFERENCES "Report"("id") ON DELETE SET NULL ON UPDATE CASCADE;
EXCEPTION WHEN duplicate_object THEN NULL; END $$;
ALTER TABLE "JobCommsEvent" ENABLE ROW LEVEL SECURITY;

-- Append-only: refuse DELETE, and any UPDATE except the report link going
-- NULL (ON DELETE SET NULL when a report is deleted).
CREATE OR REPLACE FUNCTION job_comms_event_append_only() RETURNS trigger AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'JobCommsEvent is append-only';
  END IF;
  IF NEW."reportId" IS NULL
     AND NEW."id" = OLD."id" AND NEW."kind" = OLD."kind" AND NEW."channel" = OLD."channel"
     AND NEW."summary" = OLD."summary" AND NEW."actorKind" = OLD."actorKind"
     AND NEW."occurredAt" = OLD."occurredAt"
     AND NEW."workspaceId" IS NOT DISTINCT FROM OLD."workspaceId"
     AND NEW."actorUserId" IS NOT DISTINCT FROM OLD."actorUserId"
     AND NEW."contentSha256" IS NOT DISTINCT FROM OLD."contentSha256" THEN
    RETURN NEW;
  END IF;
  RAISE EXCEPTION 'JobCommsEvent is append-only';
END;
$$ LANGUAGE plpgsql;
-- Created once; a re-run leaves the existing trigger in place (no DROP, so the
-- additive-only check stays clean).
DO $$ BEGIN
  CREATE TRIGGER job_comms_event_append_only
    BEFORE UPDATE OR DELETE ON "JobCommsEvent"
    FOR EACH ROW EXECUTE FUNCTION job_comms_event_append_only();
EXCEPTION WHEN duplicate_object THEN NULL; END $$;
