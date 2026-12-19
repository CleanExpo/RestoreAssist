-- Health beacon from clients' own copies of RestoreAssist.
--
-- Additive only: one new table. No existing table, column or type is changed.
-- Reverse: down.sql in this folder.
--
-- One row per licence, overwritten by each report. It holds the licence id, the
-- release version, whether the copy's health check passed, and when it last
-- reported. The licence text itself is never stored.

-- CreateTable
CREATE TABLE "SelfHostedCopy" (
    "licenceId" TEXT NOT NULL,
    "version" TEXT NOT NULL,
    "healthy" BOOLEAN NOT NULL,
    "lastSeenAt" TIMESTAMPTZ NOT NULL,

    CONSTRAINT "SelfHostedCopy_pkey" PRIMARY KEY ("licenceId"),
    CONSTRAINT "SelfHostedCopy_version_check" CHECK (char_length("version") BETWEEN 1 AND 64)
);

-- Default-deny for the Supabase API roles; the app reaches this table through
-- Prisma as the table owner.
ALTER TABLE "SelfHostedCopy" ENABLE ROW LEVEL SECURITY;
