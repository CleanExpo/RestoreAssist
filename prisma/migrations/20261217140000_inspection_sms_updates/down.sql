-- Removes SMS consent and recipient history. Roll back the application first.
DROP INDEX IF EXISTS "ClientCommsLog_recipientClientId_idx";
ALTER TABLE "ClientCommsLog" DROP COLUMN IF EXISTS "recipientClientId";
ALTER TABLE "Inspection" DROP COLUMN IF EXISTS "smsUpdatesEnabled";
ALTER TABLE "Inspection" DROP COLUMN IF EXISTS "smsConsentMobile";
