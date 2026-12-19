#!/usr/bin/env bash
#
# RestoreAssist - restore rehearsal, local only, never production.
#
# What it proves: a pg_dump of a database built the way production is built
# (every migration in prisma/migrations, then seed rows) can be restored into
# an empty Postgres, and the key tables come back with the same row counts.
# It also proves the check can fail: a wrong expected count and a truncated
# dump must each be refused. A restore check that has never been seen to fail
# proves nothing.
#
# Safety: both databases are throwaway containers on this machine. The source
# database listens on 127.0.0.1 only. Nothing here reads DATABASE_URL, .env or
# any credential, and nothing connects anywhere else. The password below is
# for a database that exists for a few minutes and is discarded.
#
# Usage: bash scripts/ops/restore-rehearsal.sh
# Output: also written to $RA_REHEARSAL_OUT
#         (default docs/operations/rehearsals/restore-rehearsal-latest.txt)
# Needs: Docker with a running daemon, Node (npm ci already run).
set -euo pipefail

export PATH="/usr/local/bin:/opt/homebrew/bin:$PATH"
ROOT="$(git rev-parse --show-toplevel)"
cd "$ROOT"

IMAGE=pgvector/pgvector@sha256:ccc6e83d6e35e931dc7c5def2022729d5a6c370318d099181995567ff1fb4d6b
OUT="${RA_REHEARSAL_OUT:-docs/operations/rehearsals/restore-rehearsal-latest.txt}"
SRC="ra-rehearsal-src-$$-$RANDOM"
WORK="$(mktemp -d)"
# The four index-only migrations CI also skips: Supabase CONCURRENTLY syntax
# cannot run inside a transaction. Every other migration is applied.
PRE_RESOLVED=(
  20260407_n1_performance_indexes
  20260407_perf_composite_indexes
  20260516010000_inspection_close_terminal_index
  20260828213100_job_file_audit_intake_replay_guard_index
)
# Cleanup is armed only after this script created the container (a name
# collision must not remove someone else's), and -v removes the anonymous data
# volume so no seeded or restored rows outlive the run.
cleanup() {
  [ -n "${SRC_CREATED:-}" ] && docker rm -f -v "$SRC" >/dev/null 2>&1 || true
  rm -rf "$WORK"
}
trap cleanup EXIT

command -v docker >/dev/null 2>&1 || { echo "needs Docker" >&2; exit 127; }
docker info >/dev/null 2>&1 || { echo "docker has no reachable daemon" >&2; exit 127; }
case "${DOCKER_HOST:-}" in "" | unix://*) ;; *) echo "refusing: DOCKER_HOST is not a local socket" >&2; exit 2 ;; esac
ctx_host="$(docker context inspect --format '{{.Endpoints.docker.Host}}' 2>/dev/null || true)"
case "$ctx_host" in unix://*) ;; *) echo "refusing: the active Docker context is not a local socket ($ctx_host)" >&2; exit 2 ;; esac
mkdir -p "$(dirname "$OUT")"
exec > >(tee "$OUT") 2>&1

echo "RestoreAssist restore rehearsal (local, throwaway databases only)"
echo "started:  $(date -u +%Y-%m-%dT%H:%M:%SZ)"
echo "commit:   $(git rev-parse HEAD)"
echo "image:    $IMAGE"
echo "migrations in repo: $(find prisma/migrations -mindepth 1 -maxdepth 1 -type d | wc -l | tr -d ' ')"

echo
echo "== 1. build the source database from migrations =="
docker run -d --name "$SRC" -e POSTGRES_USER=ci -e POSTGRES_PASSWORD=rehearsal-only -e POSTGRES_DB=ci \
  "$IMAGE" >/dev/null
SRC_CREATED=1
for i in $(seq 1 60); do
  docker exec "$SRC" pg_isready -h 127.0.0.1 -U ci -d ci >/dev/null 2>&1 && break
  sleep 1
  [ "$i" = "60" ] && { echo "source Postgres did not become ready" >&2; exit 1; }
done
# Each migration.sql is applied in folder-name order, one transaction each,
# straight into the throwaway container. This is the order and the unit Prisma
# uses, and the ledger row it would write is written too (name, sha256 of the
# file), so the restore is checked against a realistic _prisma_migrations.
docker exec "$SRC" psql -U ci -d ci -q -c "DO \$\$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname='authenticated') THEN CREATE ROLE authenticated; END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname='anon') THEN CREATE ROLE anon; END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname='service_role') THEN CREATE ROLE service_role; END IF;
END \$\$"
docker exec "$SRC" psql -U ci -d ci -q -v ON_ERROR_STOP=1 -c 'CREATE TABLE "_prisma_migrations" (
  id VARCHAR(36) PRIMARY KEY NOT NULL, checksum VARCHAR(64) NOT NULL, finished_at TIMESTAMPTZ,
  migration_name VARCHAR(255) NOT NULL, logs TEXT, rolled_back_at TIMESTAMPTZ,
  started_at TIMESTAMPTZ NOT NULL DEFAULT now(), applied_steps_count INTEGER NOT NULL DEFAULT 0)'
applied=0
for dir in prisma/migrations/*/; do
  name="$(basename "$dir")"
  case " ${PRE_RESOLVED[*]} " in *" $name "*) skipped_pre="${skipped_pre:-} $name"; continue ;; esac
  [ -f "$dir/migration.sql" ] || continue
  if ! docker exec -i "$SRC" psql -U ci -d ci -q -1 -v ON_ERROR_STOP=1 >"$WORK/mig.log" 2>&1 < "$dir/migration.sql"; then
    echo "migration $name failed to apply to an empty database:" >&2
    tail -5 "$WORK/mig.log" >&2
    exit 1
  fi
  sum="$(shasum -a 256 "$dir/migration.sql" | cut -d' ' -f1)"
  docker exec "$SRC" psql -U ci -d ci -q -v ON_ERROR_STOP=1 -c \
    "INSERT INTO \"_prisma_migrations\" (id, checksum, migration_name, finished_at, applied_steps_count) VALUES (gen_random_uuid()::text, '$sum', '$name', now(), 1)"
  applied=$((applied + 1))
done
echo "applied $applied migrations; skipped (index-only, Supabase CONCURRENTLY syntax, as CI does):${skipped_pre:-" none"}"

echo
echo "== 2. seed rows =="
docker cp scripts/ops/restore-rehearsal-seed.sql "$SRC":/tmp/seed.sql
docker exec "$SRC" psql -U ci -d ci -v ON_ERROR_STOP=1 -q -f /tmp/seed.sql

echo
echo "== 3. record the source row counts and take the dump =="
RESTORE_KEY_TABLES=()
while IFS= read -r line; do
  case "$line" in "" | "#"*) ;; *) RESTORE_KEY_TABLES+=("$line") ;; esac
done < scripts/ops/lib/restore-tables.txt
: > "$WORK/expected.tsv"
for t in "${RESTORE_KEY_TABLES[@]}"; do
  n="$(docker exec "$SRC" psql -U ci -d ci -tAq -c "SELECT count(*) FROM \"$t\"")"
  printf '%s\t%s\n' "$t" "$n" >> "$WORK/expected.tsv"
done
cat "$WORK/expected.tsv"
docker exec "$SRC" pg_dump -U ci -d ci -Fc -f /tmp/source.dump
docker cp "$SRC":/tmp/source.dump "$WORK/source.dump"
echo "dump: $(wc -c < "$WORK/source.dump" | tr -d ' ') bytes"
docker rm -f -v "$SRC" >/dev/null

echo
echo "== 4. restore into an empty throwaway database and compare counts =="
bash scripts/ops/restore-check.sh "$WORK/source.dump" --expect "$WORK/expected.tsv"

echo
echo "== 5. the check must be able to fail =="
# a) one expected count is wrong
awk 'BEGIN{FS=OFS="\t"} NR==1{$2=$2+1} {print}' "$WORK/expected.tsv" > "$WORK/tampered.tsv"
if bash scripts/ops/restore-check.sh "$WORK/source.dump" --expect "$WORK/tampered.tsv" >"$WORK/neg1.log" 2>&1; then
  echo "FAIL: a wrong expected count was accepted"; exit 1
fi
# It must fail for the reason planted, not because Docker or the image broke.
grep -q "^MISMATCH: .* expected .* rows, restored" "$WORK/neg1.log" \
  || { echo "FAIL: the tampered run failed, but not with a count mismatch:"; tail -5 "$WORK/neg1.log"; exit 1; }
echo "ok: wrong expected count refused, with a count mismatch"
# b) the dump is cut short
head -c "$(( $(wc -c < "$WORK/source.dump") / 2 ))" "$WORK/source.dump" > "$WORK/truncated.dump"
if bash scripts/ops/restore-check.sh "$WORK/truncated.dump" --expect "$WORK/expected.tsv" >"$WORK/neg2.log" 2>&1; then
  echo "FAIL: a truncated dump was accepted"; exit 1
fi
grep -q "RESTORE FAILED" "$WORK/neg2.log" \
  || { echo "FAIL: the truncated run failed, but not as a failed restore:"; tail -5 "$WORK/neg2.log"; exit 1; }
echo "ok: truncated dump refused, as a failed restore"

echo
echo "finished: $(date -u +%Y-%m-%dT%H:%M:%SZ)"
echo "RESULT: PASS (restore rehearsal, local databases only; production was not touched)"
