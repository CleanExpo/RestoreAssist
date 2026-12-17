-- Founder, 17/12/2026: customer email sent from the business's own address.
-- Additive only: one new table, no change to existing rows.
CREATE TABLE "BusinessEmailSender" (
    "id" TEXT NOT NULL,
    "organizationId" TEXT NOT NULL,
    "displayName" TEXT,
    "businessEmail" TEXT,
    "replyTo" TEXT,
    "mode" TEXT NOT NULL DEFAULT 'PLATFORM',
    "status" TEXT NOT NULL DEFAULT 'NOT_CONNECTED',
    "connectedEmail" TEXT,
    "accessToken" TEXT,
    "refreshToken" TEXT,
    "tokenExpiresAt" TIMESTAMP(3),
    "pkceVerifier" TEXT,
    "lastError" TEXT,
    "lastErrorAt" TIMESTAMP(3),
    "connectedByUserId" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "BusinessEmailSender_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "BusinessEmailSender_organizationId_key" ON "BusinessEmailSender"("organizationId");

ALTER TABLE "BusinessEmailSender" ADD CONSTRAINT "BusinessEmailSender_organizationId_fkey" FOREIGN KEY ("organizationId") REFERENCES "Organization"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- Tokens are service-only, like EmailConnection.
ALTER TABLE "BusinessEmailSender" ENABLE ROW LEVEL SECURITY;

-- Which mailbox sent a report email, and whether it bounced.
ALTER TABLE "EmailAudit" ADD COLUMN "channel" TEXT;
ALTER TABLE "EmailAudit" ADD COLUMN "fromAddress" TEXT;
ALTER TABLE "EmailAudit" ADD COLUMN "providerMessageId" TEXT;
ALTER TABLE "EmailAudit" ADD COLUMN "failedAt" TIMESTAMP(3);
ALTER TABLE "EmailAudit" ADD COLUMN "failureReason" TEXT;
CREATE INDEX "EmailAudit_providerMessageId_idx" ON "EmailAudit"("providerMessageId");

-- Why an invoice email bounced, and which mailbox sent it.
ALTER TABLE "InvoiceEmail" ADD COLUMN "bounceReason" TEXT;
ALTER TABLE "InvoiceEmail" ADD COLUMN "channel" TEXT;
