-- Founder ruling 17/12/2026: each business sets how it takes payment.
-- Additive only: a new table, no change to existing rows. Not applied by the
-- agent; production migrations are owner-gated (RULES.md rule 29).
CREATE TABLE "BusinessPaymentSettings" (
    "id" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "acceptedMethods" "PaymentMethod"[] DEFAULT ARRAY['BANK_TRANSFER']::"PaymentMethod"[],
    "bankAccountName" TEXT,
    "bankBsb" TEXT,
    "bankAccountNumber" TEXT,
    "payId" TEXT,
    "instructions" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "BusinessPaymentSettings_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "BusinessPaymentSettings_userId_key" ON "BusinessPaymentSettings"("userId");

ALTER TABLE "BusinessPaymentSettings" ADD CONSTRAINT "BusinessPaymentSettings_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- Default-deny for the Supabase API roles, as every tenant table has; the app
-- reaches this table through Prisma as the table owner, scoped by userId.
ALTER TABLE "BusinessPaymentSettings" ENABLE ROW LEVEL SECURITY;
