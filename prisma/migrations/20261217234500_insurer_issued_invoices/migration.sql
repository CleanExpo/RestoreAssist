-- Insurer-issued invoices (RCTI) received by the restorer: optional, only for
-- clients of kind INSURER (founder ruling 17/12/2026). Additive: one new table.
-- Not applied by the agent; production migrations are owner-gated (RULES.md rule 29).
CREATE TABLE "InsurerIssuedInvoice" (
    "id" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "clientId" TEXT,
    "insurerName" TEXT NOT NULL,
    "reportId" TEXT,
    "rctiNumber" VARCHAR(100) NOT NULL,
    "issueDate" TIMESTAMP(3) NOT NULL,
    "subtotalExGST" INTEGER NOT NULL,
    "gstAmount" INTEGER NOT NULL,
    "totalIncGST" INTEGER NOT NULL,
    "overrideReason" VARCHAR(500),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "InsurerIssuedInvoice_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "InsurerIssuedInvoice_userId_clientId_rctiNumber_key" ON "InsurerIssuedInvoice"("userId", "clientId", "rctiNumber");
CREATE INDEX "InsurerIssuedInvoice_userId_reportId_idx" ON "InsurerIssuedInvoice"("userId", "reportId");

-- Tax records: no delete may take them along. A user who still holds any cannot be
-- deleted (account closing hands them to the retention owner first), and one whose
-- client is deleted stays, with the insurer's name on it.
ALTER TABLE "InsurerIssuedInvoice" ADD CONSTRAINT "InsurerIssuedInvoice_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE NO ACTION ON UPDATE CASCADE;
ALTER TABLE "InsurerIssuedInvoice" ADD CONSTRAINT "InsurerIssuedInvoice_clientId_fkey" FOREIGN KEY ("clientId") REFERENCES "Client"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- Server-only, like the other money ledgers: RLS on with no client policy, so
-- only the application's server connection (which scopes by userId) reads it.
ALTER TABLE "InsurerIssuedInvoice" ENABLE ROW LEVEL SECURITY;
