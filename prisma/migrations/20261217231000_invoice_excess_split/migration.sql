-- Insurance excess split (gap 4, 17/12/2026). Additive only: two nullable
-- columns, a unique index (at most one excess invoice per insurer invoice;
-- NULLs do not collide) and a SET NULL self-reference.
ALTER TABLE "Invoice" ADD COLUMN "payerRole" TEXT;
ALTER TABLE "Invoice" ADD COLUMN "excessParentInvoiceId" TEXT;

CREATE UNIQUE INDEX "Invoice_excessParentInvoiceId_key" ON "Invoice"("excessParentInvoiceId");

ALTER TABLE "Invoice" ADD CONSTRAINT "Invoice_excessParentInvoiceId_fkey" FOREIGN KEY ("excessParentInvoiceId") REFERENCES "Invoice"("id") ON DELETE SET NULL ON UPDATE CASCADE;
