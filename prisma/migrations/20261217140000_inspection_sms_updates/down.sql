-- Removes SMS consent, recipient history and the demo-job marker. Roll back the application first.
DROP INDEX IF EXISTS "ClientCommsLog_recipientClientId_idx";
ALTER TABLE "ClientCommsLog" DROP COLUMN IF EXISTS "recipientClientId";
ALTER TABLE "Inspection" DROP COLUMN IF EXISTS "smsUpdatesEnabled";
ALTER TABLE "Inspection" DROP COLUMN IF EXISTS "smsConsentMobile";
ALTER TABLE "Inspection" DROP COLUMN IF EXISTS "isSample";
