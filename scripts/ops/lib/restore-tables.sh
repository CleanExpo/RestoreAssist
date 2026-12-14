# The tables a restore must bring back, counted before the dump and after the
# restore. One list, sourced by restore-rehearsal.sh and restore-check.sh.
# _prisma_migrations is first: a restore that loses the migration ledger makes
# the next deploy try to re-apply every migration.
RESTORE_KEY_TABLES=(
  _prisma_migrations
  User
  Organization
  Client
  Inspection
  Report
  Invoice
  AuditLog
  CronJobRun
)
