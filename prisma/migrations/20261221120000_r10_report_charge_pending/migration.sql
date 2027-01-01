-- Founder ruling R10 (Phill McGurk, 21/12/2026, D-043): starting a job from the
-- inspection form with a client must cost nothing. Its shell report is created
-- uncharged and marked here; the report credit (trial) or monthly slot (paid)
-- is taken once, when the report is first generated or written.
--
-- Additive only: one NOT NULL boolean column with a constant default. On
-- PostgreSQL 11+ this is a catalogue-only change (no table rewrite, no backfill).
-- Every existing report reads false, so no report created before this
-- migration is ever charged again.
--
-- OWNER-GATED (RULES.md rule 29): apply this before the code that reads it is
-- merged. Production build and start never run migrations, and code built from
-- the new schema names this column in every Report query.
-- Reverse: down.sql in this folder.

ALTER TABLE "Report" ADD COLUMN "reportChargePending" BOOLEAN NOT NULL DEFAULT false;
