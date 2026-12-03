-- RA-7644 (M1): per-business invoice / credit-note numbering via seriesKey.
--
-- Adds BillingSeriesSequence, backfills seriesKey from organisation owner (or
-- userId for solo accounts), seeds counters from existing documents, then
-- replaces platform-wide / per-user uniqueness with (seriesKey, number).

-- 1. Counter table
CREATE TABLE "BillingSeriesSequence" (
    "seriesKey" TEXT NOT NULL,
    "lastInvoiceNumber" INTEGER NOT NULL DEFAULT 0,
    "lastCreditNoteNumber" INTEGER NOT NULL DEFAULT 0,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "BillingSeriesSequence_pkey" PRIMARY KEY ("seriesKey")
);

-- 2. Nullable seriesKey (additive; backfill next)
ALTER TABLE "Invoice" ADD COLUMN "seriesKey" TEXT;
ALTER TABLE "CreditNote" ADD COLUMN "seriesKey" TEXT;

UPDATE "Invoice" i
SET "seriesKey" = COALESCE(
  (SELECT o."ownerId"
   FROM "User" u
   INNER JOIN "Organization" o ON u."organizationId" = o."id"
   WHERE u."id" = i."userId"),
  i."userId"
);

UPDATE "CreditNote" cn
SET "seriesKey" = COALESCE(
  (SELECT o."ownerId"
   FROM "User" u
   INNER JOIN "Organization" o ON u."organizationId" = o."id"
   WHERE u."id" = cn."userId"),
  cn."userId"
);

-- Credit notes tied to an invoice inherit the invoice series when present
UPDATE "CreditNote" cn
SET "seriesKey" = i."seriesKey"
FROM "Invoice" i
WHERE cn."invoiceId" = i."id"
  AND i."seriesKey" IS NOT NULL;

-- 3. Seed counters from issued numbers (max suffix per series)
INSERT INTO "BillingSeriesSequence" ("seriesKey", "lastInvoiceNumber", "lastCreditNoteNumber", "updatedAt")
SELECT
  s."seriesKey",
  COALESCE(inv.max_inv, 0),
  COALESCE(cn.max_cn, 0),
  now()
FROM (
  SELECT DISTINCT "seriesKey" FROM "Invoice" WHERE "seriesKey" IS NOT NULL
  UNION
  SELECT DISTINCT "seriesKey" FROM "CreditNote" WHERE "seriesKey" IS NOT NULL
) s
LEFT JOIN LATERAL (
  SELECT MAX(
    NULLIF(
      regexp_replace(
        regexp_replace(i2."invoiceNumber", '-V.*$', ''),
        '^(?:INV|CN|RA)(?:-[0-9]{4})?-([0-9]+)$',
        '\1'
      ),
      ''
    )::integer
  ) AS max_inv
  FROM "Invoice" i2
  WHERE i2."seriesKey" = s."seriesKey"
) inv ON true
LEFT JOIN LATERAL (
  SELECT MAX(
    NULLIF(
      regexp_replace(
        cn2."creditNoteNumber",
        '^(?:INV|CN|RA)(?:-[0-9]{4})?-([0-9]+)$',
        '\1'
      ),
      ''
    )::integer
  ) AS max_cn
  FROM "CreditNote" cn2
  WHERE cn2."seriesKey" = s."seriesKey"
) cn ON true;

-- 4. Uniqueness within a business series
CREATE UNIQUE INDEX "Invoice_seriesKey_invoiceNumber_key"
  ON "Invoice"("seriesKey", "invoiceNumber");

CREATE UNIQUE INDEX "CreditNote_seriesKey_creditNoteNumber_key"
  ON "CreditNote"("seriesKey", "creditNoteNumber");

CREATE INDEX "Invoice_seriesKey_invoiceNumber_idx"
  ON "Invoice"("seriesKey", "invoiceNumber");

CREATE INDEX "CreditNote_seriesKey_creditNoteNumber_idx"
  ON "CreditNote"("seriesKey", "creditNoteNumber");

-- 5. Drop replaced constraints (D-022 per-user; legacy platform-wide on CN)
DROP INDEX IF EXISTS "Invoice_userId_invoiceNumber_key";
DROP INDEX IF EXISTS "CreditNote_creditNoteNumber_key";