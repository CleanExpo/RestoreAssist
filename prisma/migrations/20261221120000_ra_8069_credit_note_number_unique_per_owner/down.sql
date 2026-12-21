-- Reverse of 20261221120000_ra_8069_credit_note_number_unique_per_owner.
--
-- Restores the platform-wide unique index on "creditNoteNumber" and the plain
-- ("userId", "creditNoteNumber") index, then drops the per-owner unique index
-- and the counter table. Fails if two owners already hold the same number;
-- resolve those rows first. Dropping "CreditNoteSequence" loses only counters:
-- the next credit note re-derives its number from the business's own highest.

CREATE UNIQUE INDEX "CreditNote_creditNoteNumber_key" ON "CreditNote"("creditNoteNumber");

CREATE INDEX "CreditNote_userId_creditNoteNumber_idx" ON "CreditNote"("userId", "creditNoteNumber");

DROP INDEX IF EXISTS "CreditNote_userId_creditNoteNumber_key";

DROP TABLE IF EXISTS "CreditNoteSequence";
