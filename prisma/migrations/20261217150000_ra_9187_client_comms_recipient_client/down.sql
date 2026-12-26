-- Reverse of 20261217150000_ra_9187_client_comms_recipient_client.
-- Owner-gated (RULES.md 29). Discards which client each email was addressed to.
-- Roll back the application first.
DROP INDEX IF EXISTS "ClientCommsLog_recipientClientId_idx";
ALTER TABLE "ClientCommsLog" DROP COLUMN IF EXISTS "recipientClientId";
