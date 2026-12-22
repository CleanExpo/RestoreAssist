-- Voice + Phone + SMS add-on: a separate per-job switch for texting the
-- client. Email updates (pulseEnabled) and texts are separate consents, so
-- connecting Twilio never starts texting jobs that only agreed to email.
--
-- Additive only: texts default to false, so every existing job stays
-- untexted until someone turns it on. PostgreSQL 11+ adds a constant default
-- without rewriting the table.
--
-- OWNER-GATED (RULES.md 29): apply before the code that reads it is merged.

SET lock_timeout = '5s';

-- AlterTable
ALTER TABLE "Inspection" ADD COLUMN "smsUpdatesEnabled" BOOLEAN NOT NULL DEFAULT false;
ALTER TABLE "Inspection" ADD COLUMN "smsConsentMobile" TEXT;
-- Marks a seeded demo job. Existing rows are left as they are.
ALTER TABLE "Inspection" ADD COLUMN "isSample" BOOLEAN NOT NULL DEFAULT false;

ALTER TABLE "ClientCommsLog" ADD COLUMN "recipientClientId" TEXT;
CREATE INDEX "ClientCommsLog_recipientClientId_idx" ON "ClientCommsLog"("recipientClientId");
