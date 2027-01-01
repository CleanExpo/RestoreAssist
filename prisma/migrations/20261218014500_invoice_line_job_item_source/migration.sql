-- Gap 3 follow-up: link an invoice line to the job consumable or receipt it
-- bills, so removing the line by editing the invoice releases the item.
-- Additive and nullable: existing lines keep NULL and are left alone.
ALTER TABLE "InvoiceLineItem" ADD COLUMN "jobItemSourceKind" VARCHAR(20);
ALTER TABLE "InvoiceLineItem" ADD COLUMN "jobItemSourceId" TEXT;
