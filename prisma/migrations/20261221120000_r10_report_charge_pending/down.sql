-- Reverse of 20261221120000_r10_report_charge_pending. Owner-gated (RULES.md 29).
-- Revert the application code BEFORE running this: code built from the new
-- schema names this column in every Report query.
--
-- Dropping the column forgets which job shells still owe their first-report
-- charge; those reports then generate without a charge. Nothing else changes.

SET lock_timeout = '5s';

ALTER TABLE "Report" DROP COLUMN IF EXISTS "reportChargePending";
