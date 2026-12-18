-- Send payments recorded in RestoreAssist to Xero (CRM audit fix 2, 17/12/2026).
-- Additive only. Not applied by the agent; production migrations are
-- owner-gated (RULES.md rule 29).
ALTER TABLE "BusinessPaymentSettings" ADD COLUMN "pushPaymentsToXero" BOOLEAN NOT NULL DEFAULT false;
ALTER TABLE "BusinessPaymentSettings" ADD COLUMN "pushPaymentsFrom" TIMESTAMP(3);
ALTER TABLE "BusinessPaymentSettings" ADD COLUMN "xeroPaymentAccountCode" TEXT;

ALTER TABLE "InvoicePayment" ADD COLUMN "externalPushStatus" TEXT;
ALTER TABLE "InvoicePayment" ADD COLUMN "externalPushAttempts" INTEGER NOT NULL DEFAULT 0;
ALTER TABLE "InvoicePayment" ADD COLUMN "externalPushError" TEXT;
ALTER TABLE "InvoicePayment" ADD COLUMN "externalPushedAt" TIMESTAMP(3);
