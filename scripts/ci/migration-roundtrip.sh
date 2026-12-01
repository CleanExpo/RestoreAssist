#!/usr/bin/env bash
#
# RestoreAssist — prove a branch's new migrations APPLY, ROLL BACK, and are ADDITIVE.
#
# WHY: "the migration worked" usually means "it ran once, forwards, on a database
# that already had everything". None of the three things that actually matter get
# checked by that:
#
#   apply          — do they apply to an EMPTY database, in order, and does the
#                    resulting schema match schema.prisma with no drift?
#   rollback       — is there a down.sql that undoes them, and does it leave the
#                    database with none of the tables, types, functions,
#                    policies, added columns, standalone indexes and named
#                    constraints the migration created?
#   additive-only  — do they touch anything that existed BEFORE this branch?
#
# "New migrations" = directories under prisma/migrations present here and absent
# at the merge base with origin/main. The comparison is against the merge base,
# not HEAD~1, so a branch with several commits is judged as a whole.
#
# Mirrors scripts/ci/test-with-db.sh for the environment (same digest-pinned
# pgvector image, same pre-resolved CONCURRENTLY list). auth.uid() comes from
# 20260401000000_ra_7716_auth_uid_shim, like any other migration.
# It uses its own container and port so it can run alongside `npm run test:db`.
#
# Usage: bash scripts/ci/migration-roundtrip.sh {apply|rollback|additive-only}
set -euo pipefail

MODE="${1:-}"
CONTAINER=ra-migration-roundtrip-pg
IMAGE=pgvector/pgvector@sha256:ccc6e83d6e35e931dc7c5def2022729d5a6c370318d099181995567ff1fb4d6b
PORT=${RA_ROUNDTRIP_PG_PORT:-5435}
BASE_REF=${RA_ROUNDTRIP_BASE_REF:-origin/main}

REPO_ROOT="$(git rev-parse --show-toplevel)"
cd "$REPO_ROOT"

# Supabase-only CONCURRENTLY syntax that cannot run inside migrate deploy's
# transaction. Kept in sync with test-with-db.sh and pr-checks.yml.
PRE_RESOLVED=(
  20260407_n1_performance_indexes
  20260407_perf_composite_indexes
  20260516010000_inspection_close_terminal_index
  20260828213100_job_file_audit_intake_replay_guard_index
)

new_migrations() {
  # Directory names present in the working tree and absent at the merge base.
  #
  # FAILS CLOSED. In a shallow clone (CI with fetch-depth: 1) `git merge-base`
  # returns empty and exits non-zero. The previous version then ran
  # `git ls-tree ""`, whose failure was swallowed by the process substitution,
  # producing an EMPTY base list — so `comm -13` reported every migration in the
  # repo's history as "new" and the checks ran against all 226 of them,
  # tripping over a legitimate DROP in a 2025 migration. A gate that turns a
  # missing base into "everything is new" is worse than no gate: it fails loudly
  # for the wrong reason and gets disabled.
  local base base_list
  if ! base="$(git merge-base HEAD "$BASE_REF" 2>/dev/null)" || [ -z "$base" ]; then
    echo "Cannot resolve merge-base of HEAD and $BASE_REF." >&2
    echo "In CI this usually means a shallow clone — set fetch-depth: 0, or point" >&2
    echo "RA_ROUNDTRIP_BASE_REF at a ref this checkout actually has." >&2
    echo "Refusing to guess: an unresolvable base would make every migration look new." >&2
    exit 4
  fi
  if ! base_list="$(git ls-tree --name-only "$base" prisma/migrations/ 2>/dev/null)"; then
    echo "git ls-tree failed at base $base — refusing to treat that as an empty base." >&2
    exit 4
  fi
  comm -13 \
    <(printf '%s\n' "$base_list" | sed 's#prisma/migrations/##' | sed 's#/$##' | sort) \
    <(migration_dirs | sort)
}

# Every migration folder name, one per line. Directories only: Prisma reads a
# migration from a directory and ignores files such as migration_lock.toml.
# A glob, never `ls`, so a name is one word whatever it contains.
migration_dirs() {
  local p
  for p in prisma/migrations/* prisma/migrations/.[!.]* prisma/migrations/..?*; do
    [ -d "$p" ] || continue
    printf '%s\n' "${p#prisma/migrations/}"
  done
}

# RA-8757 (Codex review). Every name above is passed around one per line, so a
# folder name holding a line break became two names, neither of them real, and
# that migration's SQL was never read: a DROP TABLE passed. Names are
# allow-listed instead of escaped. Every folder in this repository already fits
# (letters, digits, underscore); anything else stops the check with exit 6
# before any SQL is judged. The characters are spelled out, not written as a
# range, because a range like A-Z follows the locale.
MIGRATION_NAME_CHARS=ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789_
require_safe_migration_names() {
  local p name bad=0
  for p in prisma/migrations/* prisma/migrations/.[!.]* prisma/migrations/..?*; do
    [ -d "$p" ] || continue
    name="${p#prisma/migrations/}"
    case "$name" in
      *[!$MIGRATION_NAME_CHARS]*)
        printf 'Unsafe migration folder name: %q\n' "$name" >&2
        bad=1
        ;;
    esac
  done
  if [ "$bad" = "1" ]; then
    echo "A migration folder name may contain only letters, digits and underscore." >&2
    echo "Refusing to judge any migration until it is renamed." >&2
    exit 6
  fi
}

require_new_migrations() {
  local n
  require_safe_migration_names
  n="$(new_migrations | wc -l | tr -d ' ')"
  if [ "$n" = "0" ]; then
    # A branch that adds no migration cannot fail these checks, and must not be
    # allowed to PASS them either — a vacuous green here is exactly the thing
    # this script exists to stop.
    echo "No new migrations vs $BASE_REF. Nothing to prove; refusing a vacuous pass." >&2
    exit 3
  fi
  echo "New migrations vs $BASE_REF ($n):" >&2
  new_migrations | sed 's/^/  /' >&2
}

start_db() {
  command -v docker >/dev/null 2>&1 || { echo "needs Docker" >&2; exit 127; }
  docker info >/dev/null 2>&1 || { echo "docker CLI present but no reachable daemon" >&2; exit 127; }
  docker rm -f "$CONTAINER" >/dev/null 2>&1 || true
  docker run -d --name "$CONTAINER" \
    -e POSTGRES_USER=ci -e POSTGRES_PASSWORD=ci -e POSTGRES_DB=ci \
    -p "${PORT}:5432" "$IMAGE" >/dev/null
  local i
  for i in $(seq 1 40); do
    docker exec "$CONTAINER" pg_isready -U ci -d ci >/dev/null 2>&1 && break
    sleep 1
    [ "$i" = "40" ] && { echo "Postgres did not become ready" >&2; exit 1; }
  done
}

psql_q() { docker exec "$CONTAINER" psql -U ci -d ci -tAq -c "$1"; }

# A name as a SQL string literal body: single quotes doubled.
sql_lit() { printf '%s' "$1" | sed "s/'/''/g"; }

# How many objects of this kind, on this table, with this name exist now.
# The three kinds are the ones scripts/ci/sql_list_added_objects.py emits.
count_added_object() {
  local kind="$1" tbl name
  tbl="$(sql_lit "$2")"
  name="$(sql_lit "$3")"
  case "$kind" in
    column)
      psql_q "SELECT count(*) FROM information_schema.columns WHERE table_schema='public' AND table_name='$tbl' AND column_name='$name';"
      ;;
    index)
      psql_q "SELECT count(*) FROM pg_indexes WHERE schemaname='public' AND tablename='$tbl' AND indexname='$name';"
      ;;
    constraint)
      psql_q "SELECT count(*) FROM pg_constraint c JOIN pg_class r ON r.oid = c.conrelid JOIN pg_namespace ns ON ns.oid = r.relnamespace WHERE ns.nspname='public' AND r.relname='$tbl' AND c.conname='$name';"
      ;;
    *)
      echo "count_added_object: unknown kind '$kind'" >&2
      return 2
      ;;
  esac
}

export_db_url() {
  export DATABASE_URL="postgresql://ci:ci@localhost:${PORT}/ci"
  export DIRECT_URL="$DATABASE_URL"
  export RELEASE_DB_PROFILE=1
}

apply_all() {
  local mig
  for mig in "${PRE_RESOLVED[@]}"; do
    npx --no-install prisma migrate resolve --applied "$mig" >/dev/null 2>&1 || true
  done
  npx --no-install prisma migrate deploy
}

# The lexer these checks depend on proves itself BEFORE any of them runs.
# Its nine cases are review findings, in both directions: a fail-open hides
# destructive SQL from the check, a false red makes the check noisy enough to be
# ignored. A gate whose instrument is untested is a gate that reports whatever
# the instrument happens to say.
# A reviewed destructive migration (RA-8757). additive-only fails on any DROP,
# RENAME, type change, SET NOT NULL, TRUNCATE or DELETE FROM in a new migration.
# Some of those are deliberate and safe (a unique index replaced by a narrower
# one, a NOT NULL set after a backfill). For those, the migration's OWN folder
# may carry DESTRUCTIVE_APPROVED.md with two lines:
#
#   Approved-by: <the owner, Phill McGurk, unless he names someone else>
#   Reason: <why this destructive statement is safe for client data>
#
# The check then reports each destructive line as a warning instead of failing.
# Rules, each fail-closed: a regular file (not a symlink), both lines present
# with a non-empty value, and only its own folder counts. A malformed file
# exempts nothing and says why. It never rescues exit 4 (no merge base),
# 5 (lexer or matcher selftest) or 6 (unsafe folder name). NAMED LIMIT: the check cannot tell who typed the
# Approved-by line; the file is visible in review, and that review is the
# control.
APPROVAL_FILE=DESTRUCTIVE_APPROVED.md

# The value of a "Key: value" line, first match, surrounding space trimmed.
approval_field() {
  grep -m1 -E "^$1:" "$2" 2>/dev/null | sed -E "s/^$1:[[:space:]]*//; s/[[:space:]]+\$//" || true
}

# Prints a one-line verdict. Exit 0 = a valid approval, 1 = none or malformed.
approval_verdict() {
  local p="$1" who why
  if [ -L "$p" ]; then echo "$APPROVAL_FILE is a symlink; it must be a regular file"; return 1; fi
  if [ ! -e "$p" ]; then echo "no $APPROVAL_FILE in this migration's folder"; return 1; fi
  if [ ! -f "$p" ]; then echo "$APPROVAL_FILE is not a regular file"; return 1; fi
  who="$(approval_field Approved-by "$p")"
  why="$(approval_field Reason "$p")"
  if [ -z "$who" ]; then echo "$APPROVAL_FILE has no non-empty 'Approved-by:' line"; return 1; fi
  if [ -z "$why" ]; then echo "$APPROVAL_FILE has no non-empty 'Reason:' line"; return 1; fi
  echo "approved by $who; reason: $why"
}

# GitHub workflow-command escaping, so text from a PR's files can neither end
# the annotation early nor start a second command.
gh_data() { printf '%s' "$1" | tr -d '\r\n' | sed -e 's/%/%25/g'; }
gh_prop() { gh_data "$1" | sed -e 's/:/%3A/g' -e 's/,/%2C/g'; }

python3 scripts/ci/sql_ident.py --selftest >&2 || {
  echo "REFUSING TO RUN: the SQL lexer failed its own selftest" >&2
  exit 5
}

case "$MODE" in
  additive-only)
    # Static check. No database needed: a destructive statement is destructive
    # whether or not it happens to succeed today.
    # The destructive-statement matcher proves itself first, like the lexer.
    python3 scripts/ci/sql_find_destructive.py --selftest >&2 || {
      echo "REFUSING TO RUN: the destructive-statement matcher failed its own selftest" >&2
      exit 5
    }
    require_new_migrations
    # Every table the NEW migrations create, gathered BEFORE the per-file loop
    # because the DROP POLICY exemption below is cross-file: this branch creates
    # its tables in one migration and its policies in the next.
    # Every table the NEW migrations create, gathered BEFORE the per-file loop
    # because the DROP POLICY exemption is cross-file: this branch creates its
    # tables in one migration and its policies in the next. Names are folded the
    # way Postgres folds them, which is why this is a python helper and not a
    # grep -- see scripts/ci/sql_list_tables.py.
    # RA-8757: a name is new only if no migration AT THE MERGE BASE creates it,
    # so the base's migrations are exported from that commit, not read from the
    # working tree (a PR can edit an old migration). One helper call with every
    # new file, never xargs: a split batch would apply the search_path rule to
    # part of the branch only.
    merge_base="$(git merge-base HEAD "$BASE_REF")"
    base_tree="$(mktemp -d)"
    trap 'rm -rf "$base_tree"' EXIT
    git archive "$merge_base" prisma/migrations | tar -x -C "$base_tree"
    new_sql=()
    while IFS= read -r m; do
      [ -n "$m" ] || continue
      [ -f "prisma/migrations/$m/migration.sql" ] || continue
      new_sql+=("prisma/migrations/$m/migration.sql")
    done < <(new_migrations)
    NEW_TABLES="$(python3 scripts/ci/sql_list_tables.py --base-dir "$base_tree/prisma/migrations" ${new_sql[@]+"${new_sql[@]}"})"
    rc=0
    approved=0
    while read -r mig; do
      [ -n "$mig" ] || continue
      f="prisma/migrations/$mig/migration.sql"
      [ -f "$f" ] || continue
      # Blank everything the destructive-SQL match must not see: block
      # comments, string literals, line comments, and the DROP POLICY
      # statements exempted because they target a table this branch itself
      # creates. Line numbers are preserved. Why each pass exists, and what is
      # deliberately NOT blanked (dollar-quoted bodies), is documented in
      # scripts/ci/sql_blank_nonexecutable.py.
      stripped="$(NEW_TABLES="$NEW_TABLES" python3 scripts/ci/sql_blank_nonexecutable.py "$f")"
      # The pattern, and why it matches across line breaks, live in one place:
      # scripts/ci/sql_find_destructive.py. Output: "<line>:<text>" for each
      # line a destructive statement starts on. A matcher that cannot run is
      # exit 5, never an empty (clean) result.
      if ! hits="$(printf '%s\n' "$stripped" | python3 scripts/ci/sql_find_destructive.py)"; then
        echo "REFUSING TO RUN: the destructive-statement matcher failed on $f" >&2
        exit 5
      fi
      # The DROP POLICY exemption was applied ABOVE, per STATEMENT, before this
      # match ran — deliberately not as a filter over these result lines. A
      # line-level filter let a second statement travel on the first one's
      # exemption; see the python file for the whole history.
      if [ -n "$hits" ]; then
        # Only this migration's own folder can approve its destructive lines.
        if verdict="$(approval_verdict "prisma/migrations/$mig/$APPROVAL_FILE")"; then
          echo "APPROVED DESTRUCTIVE — $f ($verdict)" >&2
          printf '%s\n' "$hits" >&2
          # One warning annotation per destructive line, on stdout where the
          # runner reads workflow commands. Harmless text when run locally.
          while IFS= read -r hit; do
            [ -n "$hit" ] || continue
            echo "::warning file=$(gh_prop "$f"),line=$(gh_prop "${hit%%:*}"),title=Approved destructive migration::$(gh_data "${hit#*:}") ($(gh_data "$verdict"))"
          done <<EOF_HITS
$hits
EOF_HITS
          approved=$((approved + 1))
        else
          echo "NOT ADDITIVE — $f" >&2
          printf '%s\n' "$hits" >&2
          if [ -e "prisma/migrations/$mig/$APPROVAL_FILE" ] || [ -L "prisma/migrations/$mig/$APPROVAL_FILE" ]; then
            echo "  exception NOT accepted: $verdict" >&2
          fi
          rc=1
        fi
      fi
    done < <(new_migrations)
    if [ "$rc" = "0" ]; then
      if [ "$approved" = "0" ]; then
        echo "additive-only: PASS — new migrations create, they do not alter or destroy"
      else
        echo "additive-only: PASS WITH APPROVED DESTRUCTIVE SQL — $approved new migration(s) DO alter or destroy existing schema or data under a $APPROVAL_FILE exception (see the warnings above); every other new migration only creates"
      fi
    fi
    exit "$rc"
    ;;

  apply)
    require_new_migrations
    trap 'docker rm -f "$CONTAINER" >/dev/null 2>&1 || true' EXIT
    start_db
    export_db_url
    echo "==> Applying every migration to an EMPTY database"
    apply_all
    echo "==> Checking that the new migrations fully realise the new models"
    #
    # SCOPE, stated because an unscoped claim here would be false. This repo has
    # PRE-EXISTING divergence between its migration history and schema.prisma —
    # 143 statements at the time of writing (timestamp precision, dropped
    # defaults, index names, and pgvector columns Prisma cannot express and
    # which are documented as raw-SQL-managed). That divergence is real, it is
    # not any one branch's, and asserting "zero drift" here would make this
    # check unpassable and therefore ignored.
    #
    # So the assertion is narrowed to what a branch is actually responsible for:
    # after its migrations run, the diff back to schema.prisma must contain NO
    # statement naming an object the branch introduced. If it does, the
    # migration and the model disagree about the branch's own tables.
    #
    # RA_ROUNDTRIP_OBJECT_RE names those objects. It defaults to the AI-runtime
    # prefix; a later branch sets it to its own.
    OBJECT_RE=${RA_ROUNDTRIP_OBJECT_RE:-'"Ai(Runner|Job|Style)'}
    diff_out="$(npx --no-install prisma migrate diff \
      --from-config-datasource \
      --to-schema prisma/schema.prisma \
      --script)"

    # Positive control on the instrument: the diff must be able to SAY something
    # about this repo at all. An empty diff here would mean the drift vanished,
    # which is possible and good — but a diff that failed to run also prints
    # nothing, and the two must not be confused.
    if [ -z "$diff_out" ]; then
      echo "CONTROL FAILED — migrate diff produced no output at all; treat as unproven, not clean" >&2
      exit 1
    fi

    residual="$(printf '%s\n' "$diff_out" | grep -E "$OBJECT_RE" || true)"
    if [ -n "$residual" ]; then
      echo "DRIFT IN THIS BRANCH'S OWN OBJECTS — the migration does not build what the models declare:" >&2
      printf '%s\n' "$residual" >&2
      exit 1
    fi

    pre_existing="$(printf '%s\n' "$diff_out" | grep -cE '^-- ' || true)"
    echo "apply: PASS — all migrations apply to an empty database, and none of the"
    echo "       ${pre_existing} residual diff statements name an object this branch introduced"
    echo "       (that residual is the repo's pre-existing migrations-vs-schema divergence)"
    ;;

  rollback)
    require_new_migrations
    trap 'docker rm -f "$CONTAINER" >/dev/null 2>&1 || true' EXIT
    start_db
    export_db_url
    echo "==> Applying every migration"
    apply_all >/dev/null

    # Every new migration must ship a down.sql. A missing one is a FAIL, never a
    # skip: "there was nothing to roll back" and "we never checked" read
    # identically in a log, and only one of them is safe.
    # Not `mapfile`: macOS ships bash 3.2, where it does not exist. CI runs
    # bash 5, so a mapfile here would work there and die on every dev machine.
    migs=()
    while IFS= read -r m; do
      [ -n "$m" ] && migs+=("$m")
    done < <(new_migrations)

    for mig in "${migs[@]}"; do
      [ -f "prisma/migrations/$mig/down.sql" ] || {
        echo "MISSING down.sql for $mig — a migration with no tested reverse is not reversible" >&2
        exit 1
      }
    done

    # Columns, standalone indexes and named constraints the new migrations ADD
    # TO TABLES (RA-8388). The passes further down enumerate only CREATE TABLE,
    # CREATE TYPE, CREATE FUNCTION and policies; a migration that only adds
    # columns, indexes and foreign keys to tables that already exist creates
    # none of those, so an EMPTY down.sql still printed PASS.
    #
    # The list is taken BEFORE the rollback and each object must be PRESENT
    # now. That is the positive control: it proves the query can see this very
    # object, so "absent" after the down.sql means "removed" and not "looked in
    # the wrong place" or "misread the name".
    python3 scripts/ci/sql_list_added_objects.py --selftest >&2 || {
      echo "REFUSING TO RUN: sql_list_added_objects.py failed its own selftest" >&2
      exit 5
    }
    added_files=()
    for mig in "${migs[@]}"; do
      if [ -f "prisma/migrations/$mig/migration.sql" ]; then
        added_files+=("prisma/migrations/$mig/migration.sql")
      fi
    done
    ADDED=""
    if [ "${#added_files[@]}" -gt 0 ]; then
      # A parse failure exits non-zero and stops here (set -e): a short list
      # would read as "nothing else to check".
      ADDED="$(python3 scripts/ci/sql_list_added_objects.py "${added_files[@]}")"
    fi
    n_col=0; n_idx=0; n_con=0
    while IFS="$(printf '\t')" read -r kind tbl name; do
      [ -n "$kind" ] || continue
      n="$(count_added_object "$kind" "$tbl" "$name")"
      if [ "$n" != "1" ]; then
        echo "CONTROL FAILED - $kind $name on $tbl is not visible after apply (count=$n), so its absence after rollback would prove nothing" >&2
        exit 1
      fi
      case "$kind" in
        column) n_col=$((n_col + 1)) ;;
        index) n_idx=$((n_idx + 1)) ;;
        constraint) n_con=$((n_con + 1)) ;;
      esac
    done <<EOF_ADDED
$ADDED
EOF_ADDED
    echo "control: present after apply - $n_col added column(s), $n_idx standalone index(es), $n_con named constraint(s)"

    # Reverse order, so a later migration's objects go before an earlier one's.
    for (( idx=${#migs[@]}-1 ; idx>=0 ; idx-- )); do
      mig="${migs[idx]}"
      echo "==> down.sql for $mig"
      docker exec -i "$CONTAINER" psql -U ci -d ci -v ON_ERROR_STOP=1 -q < "prisma/migrations/$mig/down.sql"
    done

    # Positive control on the assertion itself: prove the query CAN see a table,
    # so "0 remaining" below means "removed" and not "the check is looking in the
    # wrong place". Workspace predates this branch and must still be there.
    ctl="$(psql_q "SELECT count(*) FROM information_schema.tables WHERE table_schema='public' AND table_name='Workspace';")"
    if [ "$ctl" = "1" ]; then
      echo "control: the existence query sees pre-existing tables (Workspace found)"
    else
      echo "CONTROL FAILED — the existence query cannot see Workspace, so a zero below would prove nothing" >&2
      exit 1
    fi

    # Now assert every table and type the new migrations created is gone.
    rc=0
    while read -r mig; do
      [ -n "$mig" ] || continue
      f="prisma/migrations/$mig/migration.sql"
      [ -f "$f" ] || continue
      for t in $(grep -oE 'CREATE TABLE ("?[A-Za-z_][A-Za-z0-9_]*"?)' "$f" | awk '{print $3}' | tr -d '"' | sort -u); do
        n="$(psql_q "SELECT count(*) FROM information_schema.tables WHERE table_schema='public' AND table_name='$t';")"
        [ "$n" = "0" ] || { echo "STILL PRESENT after rollback: table $t" >&2; rc=1; }
      done
      for ty in $(grep -oE 'CREATE TYPE ("?[A-Za-z_][A-Za-z0-9_]*"?)' "$f" | awk '{print $3}' | tr -d '"' | sort -u); do
        n="$(psql_q "SELECT count(*) FROM pg_type WHERE typname='$ty';")"
        [ "$n" = "0" ] || { echo "STILL PRESENT after rollback: type $ty" >&2; rc=1; }
      done
      # Functions, because this check enumerated only tables and types and a
      # trigger function is neither. A down.sql that dropped the tables and
      # forgot the functions would have left them behind and still reported
      # PASS — the leak was invisible to the very check whose job is to see it.
      # Triggers need no separate pass: a dropped table takes its triggers, and
      # a surviving trigger keeps its function alive, so a leaked function is
      # what a leaked trigger looks like from here.
      for fn in $(grep -oEi 'CREATE (OR REPLACE )?FUNCTION "?([A-Za-z_][A-Za-z0-9_]*)"?' "$f" | sed -E 's/.*[[:space:]]"?([A-Za-z_][A-Za-z0-9_]*)"?$/\1/' | sort -u); do
        n="$(psql_q "SELECT count(*) FROM pg_proc p JOIN pg_namespace ns ON ns.oid = p.pronamespace WHERE ns.nspname='public' AND p.proname='$fn';")"
        [ "$n" = "0" ] || { echo "STILL PRESENT after rollback: function $fn" >&2; rc=1; }
      done
      # Policies, by (policy, table) pair. A policy on a NEW table goes with its
      # table, so those are free — but a migration may add a policy to a
      # PRE-EXISTING table, and that one survives every DROP TABLE in the
      # down.sql. Review round 3 (P1): without this, such a policy leaks and
      # stays ACTIVE on live rows while the check still prints PASS.
      while read -r pol tbl; do
        [ -n "$pol" ] || continue
        n="$(psql_q "SELECT count(*) FROM pg_policies WHERE schemaname='public' AND tablename='$tbl' AND policyname='$pol';")"
        [ "$n" = "0" ] || { echo "STILL PRESENT after rollback: policy $pol on $tbl" >&2; rc=1; }
      done < <(python3 scripts/ci/sql_list_policies.py "$f")
    done < <(new_migrations)
    # Every added column, standalone index and named constraint seen present
    # above must now be gone, each named if it is not.
    while IFS="$(printf '\t')" read -r kind tbl name; do
      [ -n "$kind" ] || continue
      n="$(count_added_object "$kind" "$tbl" "$name")"
      [ "$n" = "0" ] || { echo "STILL PRESENT after rollback: $kind $name on $tbl" >&2; rc=1; }
    done <<EOF_ADDED
$ADDED
EOF_ADDED
    # The claim names its own SCOPE. "Every object" was wider than what this
    # check inspects, and review round 3 was right to call it: an unscoped claim
    # is how a leak of some object class nobody enumerated gets read as proof
    # there was none. Inspected here: tables, types, functions, policies, and
    # (RA-8388) columns added by ALTER TABLE, standalone indexes and named
    # constraints. NOT inspected: sequences, views, extensions, grants, triggers
    # on pre-existing tables, changed defaults, and the _prisma_migrations row,
    # which no down.sql removes: after a rollback the ledger still says the
    # migration is applied (scripts/ci/ra-8388-migration-applied.sql reads the
    # objects for that reason). A branch that creates an uninspected kind must
    # extend this list rather than inherit the word "every".
    if [ "$rc" = "0" ]; then
      echo "rollback: PASS — every table, type, function, policy, added column, standalone index and named constraint the new migrations created is gone ($n_col column(s), $n_idx index(es) and $n_con constraint(s) were seen present before the rollback), and pre-existing tables remain"
      echo "       NOT inspected: sequences, views, extensions, grants, triggers on pre-existing tables, and the _prisma_migrations row (down.sql leaves it saying applied)"
    fi
    exit "$rc"
    ;;

  *)
    echo "usage: bash scripts/ci/migration-roundtrip.sh {apply|rollback|additive-only}" >&2
    exit 2
    ;;
esac
