-- RA-9187: record which client an update email was addressed to, so it stays on
-- that client's history when the job moves to another client.
--
-- Additive only: one nullable column and its index. Existing rows are left as
-- they are (NULL means "client not recorded"); nothing is backfilled.
-- No foreign key on purpose: the record must survive the client being deleted.
--
-- OWNER-GATED (RULES.md 29): apply before the code that reads it is merged.

SET lock_timeout = '5s';

-- AlterTable
ALTER TABLE "ClientCommsLog" ADD COLUMN "recipientClientId" TEXT;

-- CreateIndex
CREATE INDEX "ClientCommsLog_recipientClientId_idx" ON "ClientCommsLog"("recipientClientId");
