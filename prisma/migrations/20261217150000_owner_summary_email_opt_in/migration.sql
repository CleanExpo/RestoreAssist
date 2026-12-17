-- Owner evening summary email: opt-in flag per workspace (founder, 17/12/2026).
--
-- Additive only: one new column with a default. No existing data changes; every
-- existing workspace reads false, so the cron sends nothing until an owner opts in.
-- Reverse: down.sql in this folder (owner-gated).
--
-- OWNER-GATED: apply before the code that reads it is merged.
ALTER TABLE "Workspace" ADD COLUMN "ownerSummaryEmailEnabled" BOOLEAN NOT NULL DEFAULT false;
