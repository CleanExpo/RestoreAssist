#!/usr/bin/env bash
#
# RestoreAssist - restore a pg_dump (custom format) into a throwaway local
# Postgres and check the key tables came back.
#
# Usage: bash scripts/ops/restore-check.sh <dump-file> [--expect <counts.tsv>]
#
#   --expect  a tab-separated file of "table<TAB>row count" lines taken from
#             the source database before the dump. Every table in the file
#             must be present and match exactly. Without it, the check only
#             requires that every key table exists and the migration ledger is
#             not empty, and says so: counts alone cannot show nothing was lost.
#
# Exit: 0 restored and matches; 1 restore failed or a count differs; 2 bad use.
#
# Safety: takes a FILE, never a connection string. The only database it talks
# to is its own container, which publishes no port and is removed on exit.
# Restoring a production dump needs the dump file only; production is never
# contacted from here. Pass a dump that holds personal information only on a
# machine you are entitled to hold it on (see docs/operations/RESTORE-RUNBOOK.md).
set -euo pipefail

export PATH="/usr/local/bin:/opt/homebrew/bin:$PATH"
ROOT="$(git rev-parse --show-toplevel)"
IMAGE="${RA_RESTORE_IMAGE:-pgvector/pgvector@sha256:ccc6e83d6e35e931dc7c5def2022729d5a6c370318d099181995567ff1fb4d6b}"

DUMP="${1:-}"
EXPECT=""
if [ -z "$DUMP" ]; then echo "usage: restore-check.sh <dump-file> [--expect counts.tsv]" >&2; exit 2; fi
shift
while [ $# -gt 0 ]; do
  case "$1" in
    --expect) EXPECT="${2:-}"; shift 2 ;;
    *) echo "unknown argument: $1" >&2; exit 2 ;;
  esac
done
[ -f "$DUMP" ] || { echo "no such dump file: $DUMP" >&2; exit 2; }
if [ -n "$EXPECT" ] && [ ! -f "$EXPECT" ]; then echo "no such expected-counts file: $EXPECT" >&2; exit 2; fi
command -v docker >/dev/null 2>&1 || { echo "needs Docker" >&2; exit 127; }
docker info >/dev/null 2>&1 || { echo "docker has no reachable daemon" >&2; exit 127; }
# The dump may hold customer data and `docker cp` would send it to whatever
# daemon the active context names. Refuse anything but a socket on this machine.
case "${DOCKER_HOST:-}" in "" | unix://*) ;; *) echo "refusing: DOCKER_HOST is not a local socket" >&2; exit 2 ;; esac
ctx_host="$(docker context inspect --format '{{.Endpoints.docker.Host}}' 2>/dev/null || true)"
case "$ctx_host" in unix://*) ;; *) echo "refusing: the active Docker context is not a local socket ($ctx_host)" >&2; exit 2 ;; esac

RESTORE_KEY_TABLES=()
while IFS= read -r line; do
  case "$line" in "" | "#"*) ;; *) RESTORE_KEY_TABLES+=("$line") ;; esac
done < "$ROOT/scripts/ops/lib/restore-tables.txt"
[ "${#RESTORE_KEY_TABLES[@]}" -gt 0 ] || { echo "no key tables listed" >&2; exit 2; }

# A unique name, and cleanup is armed only once this script has created the
# container, so a name collision can never remove somebody else's. -v removes
# the Postgres image's anonymous data volume: restored customer rows must not
# outlive the check.
C="ra-restore-check-$$-$RANDOM"
LOG="$(mktemp)"
cleanup() {
  [ -n "${CREATED:-}" ] && docker rm -f -v "$C" >/dev/null 2>&1 || true
  rm -f "$LOG"
}
trap cleanup EXIT

docker run -d --name "$C" -e POSTGRES_USER=ci -e POSTGRES_PASSWORD=restore-only -e POSTGRES_DB=restored \
  "$IMAGE" >/dev/null
CREATED=1
# -h 127.0.0.1: the image's temporary start-up server listens on the socket
# only, so answering over TCP means the real server is up.
for i in $(seq 1 60); do
  docker exec "$C" pg_isready -h 127.0.0.1 -U ci -d restored >/dev/null 2>&1 && break
  sleep 1
  [ "$i" = "60" ] && { echo "restore target did not become ready" >&2; exit 1; }
done

# Supabase-built dumps carry policies for these roles; pg_dump does not dump
# roles, so a fresh server lacks them and the restore would fail on that alone.
docker exec "$C" psql -U ci -d restored -q -c "DO \$\$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname='authenticated') THEN CREATE ROLE authenticated; END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname='anon') THEN CREATE ROLE anon; END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname='service_role') THEN CREATE ROLE service_role; END IF;
END \$\$"

docker cp "$DUMP" "$C":/tmp/restore.dump
# A dump that restores with errors is a failed restore: --exit-on-error.
if ! docker exec "$C" pg_restore -U ci -d restored --no-owner --no-privileges --exit-on-error /tmp/restore.dump >"$LOG" 2>&1; then
  echo "RESTORE FAILED: pg_restore reported an error:" >&2
  tail -5 "$LOG" >&2
  exit 1
fi
echo "pg_restore finished with no errors"

status=0
echo "table                      restored rows"
for t in "${RESTORE_KEY_TABLES[@]}"; do
  if ! n="$(docker exec "$C" psql -U ci -d restored -tAq -c "SELECT count(*) FROM \"$t\"" 2>/dev/null)"; then
    printf '%-26s MISSING\n' "$t"
    echo "MISMATCH: table $t is missing after restore" >&2
    status=1
    continue
  fi
  printf '%-26s %s\n' "$t" "$n"
  if [ -n "$EXPECT" ]; then
    want="$(awk -F'\t' -v t="$t" '$1==t{print $2}' "$EXPECT")"
    if [ -z "$want" ]; then
      echo "MISMATCH: $t has no expected count in $EXPECT" >&2
      status=1
    elif [ "$want" != "$n" ]; then
      echo "MISMATCH: $t expected $want rows, restored $n" >&2
      status=1
    fi
  fi
done

if [ -n "$EXPECT" ]; then
  # Every line the expected file carries must be one this run checked.
  while IFS="$(printf '\t')" read -r name _; do
    [ -n "$name" ] || continue
    case " ${RESTORE_KEY_TABLES[*]} " in
      *" $name "*) ;;
      *) echo "MISMATCH: expected file lists $name, which is not in restore-tables.txt and was not checked" >&2; status=1 ;;
    esac
  done < "$EXPECT"
fi

if [ -z "$EXPECT" ]; then
  led="$(docker exec "$C" psql -U ci -d restored -tAq -c 'SELECT count(*) FROM "_prisma_migrations"')"
  echo "NOTE: no --expect file, so row counts were NOT compared with the source."
  [ "$led" -gt 0 ] || { echo "MISMATCH: migration ledger is empty" >&2; status=1; }
fi

if [ "$status" = "0" ]; then echo "RESTORE CHECK: PASS"; else echo "RESTORE CHECK: FAIL" >&2; fi
exit "$status"
