-- Overdue invoice reminders (CRM audit fix 1, 17/12/2026).
-- Additive. PaymentReminder has never been written by the app (audit
-- evidence), so the unique index cannot meet duplicate rows. Not applied by
-- the agent; production migrations are owner-gated (RULES.md rule 29).
ALTER TABLE "BusinessPaymentSettings" ADD COLUMN "remindersEnabled" BOOLEAN NOT NULL DEFAULT false;

CREATE UNIQUE INDEX "PaymentReminder_invoiceId_reminderType_key" ON "PaymentReminder"("invoiceId", "reminderType");
