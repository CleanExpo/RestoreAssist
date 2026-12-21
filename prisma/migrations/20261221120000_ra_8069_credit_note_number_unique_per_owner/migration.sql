-- RA-8069: credit-note numbers are unique per owner, not per platform.
--
-- WHY
--   Every business numbers its own credit notes (CN-{year}-0001, -0002, ...),
--   but "CreditNote_creditNoteNumber_key" made the number unique across ALL
--   users. Invoices had the same clash and were fixed by D-022
--   (20260926090000_d022_invoice_number_unique_per_owner); credit notes were
--   left out. Commit 67a02d877 works around it in code by skipping numbers
--   another business holds, which leaves gaps in each business's sequence.
--
-- WHAT IT CHANGES
--   1. Adds "CreditNoteSequence": one counter row per business owner per
--      year, the credit-note twin of "InvoiceSequence". The code that draws
--      from it ships separately, after this migration is live. Until then the
--      table stays empty and nothing reads it.
--   2. Adds a unique index on ("userId", "creditNoteNumber"), then drops the
--      platform-wide unique index on "creditNoteNumber" and the plain
--      ("userId", "creditNoteNumber") index the new unique one replaces.
--
-- SAFE WITH THE CODE ON MAIN TODAY
--   The current allocator (lib/invoices/credit-note-number.ts) picks numbers
--   no business holds, so it satisfies both the old and the new index. This
--   migration can be applied before or after its PR merges.
--
-- NOT ADDITIVE, ON PURPOSE
--   `migration-roundtrip.sh additive-only` flags the DROP INDEX statements.
--   They only relax a constraint: no column, row or data is removed, and every
--   existing row already satisfies the new index because it satisfied the
--   stricter old one. The new unique index is created first, so there is no
--   moment with no uniqueness at all.
--
-- REVERSIBLE
--   down.sql restores the platform-wide index. That fails once two owners
--   hold the same number, which is the state this migration exists to allow.

CREATE TABLE "CreditNoteSequence" (
    "id" TEXT NOT NULL,
    "year" INTEGER NOT NULL,
    "lastNumber" INTEGER NOT NULL DEFAULT 0,
    "userId" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "CreditNoteSequence_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "CreditNoteSequence_userId_year_key" ON "CreditNoteSequence"("userId", "year");

ALTER TABLE "CreditNoteSequence" ADD CONSTRAINT "CreditNoteSequence_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;

CREATE UNIQUE INDEX "CreditNote_userId_creditNoteNumber_key" ON "CreditNote"("userId", "creditNoteNumber");

DROP INDEX "CreditNote_creditNoteNumber_key";

DROP INDEX "CreditNote_userId_creditNoteNumber_idx";
