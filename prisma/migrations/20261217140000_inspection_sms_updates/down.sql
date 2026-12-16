-- Reverses 20261217140000_inspection_sms_updates. Loses only which jobs had
-- texts turned on; run only after the code reading the column is removed.
ALTER TABLE "Inspection" DROP COLUMN IF EXISTS "smsUpdatesEnabled";
