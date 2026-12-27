-- Reverse of 20261217120000_self_hosted_copy.
--
-- Drops the one table the forward migration adds (its check and row-level
-- security go with it). Nothing that existed before is touched.
--
-- This DISCARDS the last report from each client copy. Each copy reports again
-- within a day once the table is back.
--
-- Revert the application code BEFORE running this: code built from the new
-- schema writes this table on every report.
--
-- A statement that cannot get its lock within 5 seconds fails instead of making
-- other queries wait behind it. The drop is IF EXISTS, so the file can be run
-- again after a failure.

SET lock_timeout = '5s';

DROP TABLE IF EXISTS "SelfHostedCopy";
