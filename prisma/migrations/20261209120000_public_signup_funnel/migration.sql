-- Public sign-up funnel: page view, submit, trial created, first report.
--
-- Additive only: one new table. No existing table or column is changed.
-- referrerHost stores a fixed bucket (chatgpt.com, google, direct, other),
-- never a raw private hostname. userId is optional because the view is
-- recorded before an account exists.
--
-- OWNER-GATED: production build does not apply migrations. Apply this before
-- the sign-up page that writes the table is serving traffic.
--
-- Default-deny for the Supabase API roles. The app writes through Prisma as
-- the table owner.

SET lock_timeout = '5s';

CREATE TABLE "PublicFunnelEvent" (
    "id" TEXT NOT NULL,
    "eventName" TEXT NOT NULL,
    "referrerHost" TEXT NOT NULL,
    "ref" TEXT,
    "utmSource" TEXT,
    "utmMedium" TEXT,
    "utmCampaign" TEXT,
    "utmContent" TEXT,
    "utmTerm" TEXT,
    "userId" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "PublicFunnelEvent_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "PublicFunnelEvent_event_check" CHECK (
        "eventName" IN (
            'signup_viewed',
            'signup_submitted',
            'signup_succeeded',
            'first_report_created'
        )
    )
);

CREATE INDEX "PublicFunnelEvent_eventName_createdAt_idx" ON "PublicFunnelEvent"("eventName", "createdAt");

CREATE INDEX "PublicFunnelEvent_referrerHost_createdAt_idx" ON "PublicFunnelEvent"("referrerHost", "createdAt");

CREATE INDEX "PublicFunnelEvent_userId_idx" ON "PublicFunnelEvent"("userId");

ALTER TABLE "PublicFunnelEvent" ADD CONSTRAINT "PublicFunnelEvent_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE SET NULL ON UPDATE CASCADE;

ALTER TABLE "PublicFunnelEvent" ENABLE ROW LEVEL SECURITY;
