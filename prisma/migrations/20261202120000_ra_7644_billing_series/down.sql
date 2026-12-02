-- RA-7644 rollback — fails once two businesses share the same display number.

CREATE UNIQUE INDEX "Invoice_userId_invoiceNumber_key" ON "Invoice"("userId", "invoiceNumber");

DROP INDEX IF EXISTS "Invoice_seriesKey_invoiceNumber_key";
DROP INDEX IF EXISTS "Invoice_seriesKey_invoiceNumber_idx";
ALTER TABLE "Invoice" DROP COLUMN IF EXISTS "seriesKey";

CREATE UNIQUE INDEX "CreditNote_creditNoteNumber_key" ON "CreditNote"("creditNoteNumber");

DROP INDEX IF EXISTS "CreditNote_seriesKey_creditNoteNumber_key";
DROP INDEX IF EXISTS "CreditNote_seriesKey_creditNoteNumber_idx";
ALTER TABLE "CreditNote" DROP COLUMN IF EXISTS "seriesKey";

DROP TABLE IF EXISTS "BillingSeriesSequence";