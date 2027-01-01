-- Reverse of 20261223090000_founding_trial_programme. Owner-gated (RULES.md 29).
--
-- Rolling back the feature is reverting its code; run this only when a table
-- itself is the fault. It DISCARDS which businesses are enrolled and which
-- feedback has reached the planning board, and which business each piece of
-- feedback was for (the feedback itself is kept).
-- Revert and deploy the code first, then export any rows.

BEGIN;

SET LOCAL lock_timeout = '5s';

DROP TABLE IF EXISTS "FeedbackPlanningTicket";

DROP TABLE IF EXISTS "FoundingTrialEnrolment";

ALTER TABLE "Feedback" DROP COLUMN IF EXISTS "organizationId";

DELETE FROM "_prisma_migrations" WHERE "migration_name" = '20261223090000_founding_trial_programme';

COMMIT;
