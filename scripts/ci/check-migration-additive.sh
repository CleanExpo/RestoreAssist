#!/usr/bin/env bash
#
# RestoreAssist: the pull-request form of `migration-roundtrip.sh additive-only`
# (RA-8757). Run by the "Migration additive-only" job in
# .github/workflows/migration-additive-check.yml, and by its guard tests.
#
# WHY: a migration that drops or renames a column, changes its type or deletes
# rows loses client data, and nothing ran the static check that would catch it.
#
# This file is the ONE owner of the exit mapping. The workflow calls it; it does
# not re-implement the mapping inline.
#
#   roundtrip exit 0  -> PASS (new migrations only create, or a destructive one
#                        carries a valid DESTRUCTIVE_APPROVED.md; warnings shown)
#   roundtrip exit 3  -> NOT APPLICABLE, pass. Accepted only together with the
#                        roundtrip's own "No new migrations" line, so an exit 3
#                        from anywhere else cannot read as "nothing to check".
#   roundtrip exit 1  -> FAIL: a new migration is not additive
#   roundtrip exit 4  -> FAIL: the merge base could not be resolved
#   roundtrip exit 5  -> FAIL: the SQL lexer or the destructive-statement
#                        matcher failed its own selftest, or could not run
#   roundtrip exit 6  -> FAIL: a migration folder name is outside
#                        [A-Za-z0-9_], so it cannot be listed safely
#   anything else     -> FAIL
#
# A failure exits with the roundtrip's own code (or 1 for a rejected exit 3), so
# the reason stays visible to a caller.
#
# Base ref: RA_ROUNDTRIP_BASE_REF, as for migration-roundtrip.sh (default
# origin/main). Needs full history (fetch-depth: 0); a shallow clone is exit 4.
#
# NAMED LIMITS: UPDATE is not checked (a backfill is normal and an UPDATE that
# overwrites client data looks the same), nor are the other shapes listed in
# scripts/ci/sql_find_destructive.py; only new migration folders are judged;
# the check cannot tell who typed an Approved-by line. The full list is in the
# header of .github/workflows/migration-additive-check.yml.
set -uo pipefail

here="$(cd "$(dirname "$0")" && pwd)"
log="$(mktemp)"
trap 'rm -f "$log"' EXIT

bash "$here/migration-roundtrip.sh" additive-only 2>&1 | tee "$log"
rc=${PIPESTATUS[0]}

title="title=Migration additive-only"
case "$rc" in
  0)
    exit 0
    ;;
  3)
    if grep -q '^No new migrations vs ' "$log"; then
      echo "::notice ${title}::Not applicable: this pull request adds no migration folder."
      exit 0
    fi
    echo "::error ${title}::The check exited 3 without reporting 'No new migrations'; refusing to treat that as not applicable."
    exit 1
    ;;
  1)
    echo "::error ${title}::A new migration alters or destroys existing schema or data (DROP, including DROP POLICY, RENAME, type change, SET NOT NULL, TRUNCATE or DELETE FROM), or runs dynamic SQL the check cannot read (EXECUTE of a built string). If it is deliberate and safe, add DESTRUCTIVE_APPROVED.md to that migration's folder with 'Approved-by:' (the owner, Phill McGurk) and 'Reason:' lines."
    ;;
  4)
    echo "::error ${title}::Could not resolve the merge base with the base branch, so new migrations cannot be told from old ones. Refusing to guess."
    ;;
  5)
    echo "::error ${title}::The SQL lexer or the destructive-statement matcher failed its own selftest or could not run, so its verdict cannot be trusted."
    ;;
  6)
    echo "::error ${title}::A migration folder name is outside letters, digits and underscore, so the folders cannot be listed safely. Rename it."
    ;;
  *)
    echo "::error ${title}::The check exited ${rc}, which is not a known result. Treating it as a failure."
    ;;
esac
exit "$rc"
