#!/usr/bin/env bash
# test-stop-hook-loop-guard.sh — regression test for the Stop-hook block loop.
#
# The failure this guards against: Claude Code aborts a turn with
#   "A hook blocked the turn from ending N consecutive times"
# when a Stop hook keeps returning {"decision":"block"} for the same turn.
#
# claim-truthfulness is the domain that makes this unrecoverable on its own:
# it greps the CURRENT turn's assistant text for an unbacked "tests pass"
# claim. Once that text is in the transcript it cannot be un-said, so every
# re-stop in the same turn re-detects it and blocks again — forever, unless
# the hook honours stop_hook_active.
#
# Run: bash scripts/test-stop-hook-loop-guard.sh
# Exit 0 = all cases pass.

set -uo pipefail

# Start again in an environment of this test's own (RA-8717). An allow-list, because
# anything the caller exports could move what the test reads or writes: with GIT_DIR
# set, its fixtures were committed into the caller's repo. exec keeps the process id,
# so the restarted copy knows itself and an argument typed by hand does not match.
if [[ "${1:-}" != "clean-env-$$" ]]; then
  # exec gives away this process, so prove first that env runs what it is given.
  [[ "$(env -i PROBE=works "$BASH" -c 'echo "${PROBE:-}"' 2>/dev/null)" == works ]] ||
    { echo "stop-hook loop guard: NOT RUN, env does not work here"; exit 2; }
  exec env -i PATH="$PATH" TMPDIR="${TMPDIR:-/tmp}" SYSTEMROOT="${SYSTEMROOT:-}" \
    "$BASH" "${BASH_SOURCE[0]}" "clean-env-$$"
fi

# It uses only programs and flags that a plain Mac and a plain Linux both have: not every
# Mac has timeout or sha256sum, and a Mac's touch refuses -d with a date and no time.
for P in "git --version" "jq --version" "sleep 0"; do
  $P > /dev/null 2>&1 || { echo "stop-hook loop guard: NOT RUN, ${P%% *} does not work here"; exit 2; }
done

REPO_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
HOOK="$REPO_DIR/.claude/hooks/stop-verifier.sh"
# A full template, because without one the macOS mktemp ignores TMPDIR.
TMP=$(mktemp -d "${TMPDIR%/}/loop-guard.XXXXXX") && [[ -d "$TMP" ]] && TMP=$(cd "$TMP" && pwd -P) ||
  { echo "stop-hook loop guard: NOT RUN, no temporary folder could be made"; exit 2; }
trap 'rm -rf "$TMP"' EXIT

# Everything the hooks and git read or write by default stays inside TMP too.
export HOME="$TMP" GIT_CONFIG_GLOBAL=/dev/null GIT_CONFIG_SYSTEM=/dev/null
export VERIFIER_LEDGER_DIR="$TMP/ledger.d" VERIFIER_REPORTS_DIR="$TMP/reports"
export GIT_CEILING_DIRECTORIES="$TMP" HOOK_TMP="$TMP/hook.XXXXXX"
mktemp() { command mktemp "${@:-$HOOK_TMP}"; }
export -f mktemp

FAILURES=0
CHECKS=0

# Hook runs since the last check that prove nothing, one line each.
BAD_RUNS="$TMP/bad-runs"

# What one hook run said, as one word, from every byte it wrote. No word: none of these.
WORD='if length == 1 and (.[0] | type) == "object" then .[0] else empty end
  | if keys == ["decision", "reason"] and .decision == "block"
      and (.reason | type == "string" and length > 0) then "blocked"
    elif keys == ["hookSpecificOutput"] and (.hookSpecificOutput | type == "object"
      and .hookEventName == "Stop"
      and (.additionalContext | type == "string" and contains("/session-handoff"))) then "reminded"
    else empty end'

# The one way this test runs a hook: $1 is the one word it may say besides "silent", the
# rest is the command, the payload is on stdin. Prints that word. "silent" means it
# finished, exit 0, and wrote 0 bytes. Any other run (non-zero, hung, a blank line, some
# other object) prints nothing and goes in BAD_RUNS, and pass() then refuses to say ok.
run_checked() {
  local may_say="$1" dir hook watch rc word=""
  shift
  if [[ -f "$TMP/hung" ]]; then
    echo "not run, an earlier hook run hung" >> "$BAD_RUNS"
    cat > /dev/null
    return
  fi
  dir=$(command mktemp -d "$TMP/run.XXXXXX") || { echo "no folder for its output" >> "$BAD_RUNS"; return; }
  cat > "$dir/in"
  # set -m gives each its own process group, so a hook ends with everything it started.
  set -m
  "$@" < "$dir/in" > "$dir/out" 2>/dev/null &
  hook=$!
  # Stopping the watcher is not one step everywhere: on Windows its sleep can end first.
  # So it acts only after a whole sleep, and only if the hook has not finished.
  { sleep 20 && [[ ! -e "$dir/done" ]] && : > "$dir/hung" && kill -9 -- "-$hook"; } < /dev/null > /dev/null 2>&1 &
  watch=$!
  set +m
  wait "$hook" 2>/dev/null
  rc=$?
  : > "$dir/done"
  kill -9 -- "-$watch" "-$hook" 2>/dev/null
  wait "$watch" 2>/dev/null
  if [[ -f "$dir/hung" ]]; then
    : > "$TMP/hung"
    echo "hung" >> "$BAD_RUNS"
  elif (( rc != 0 )); then
    echo "exit $rc" >> "$BAD_RUNS"
  elif [[ -f "$dir/out" && ! -s "$dir/out" ]]; then
    echo silent
  else
    word=$(jq -rs "$WORD" "$dir/out" 2>/dev/null)
    if [[ "${word%$'\r'}" == "$may_say" ]]; then
      echo "$may_say"
    else
      echo "wrote $(wc -c < "$dir/out") bytes that are not the one object it may print" >> "$BAD_RUNS"
    fi
  fi
}

# Record a passing case: $1 is what held.
pass() {
  if [[ -s "$BAD_RUNS" ]]; then
    fail "$1 - not proven, a hook run was bad: $(head -n 1 "$BAD_RUNS")"
    return
  fi
  echo "  ok   — $1"
  CHECKS=$((CHECKS + 1))
}

# Record a failing case: $1 is what should have held. Sets the exit status.
fail() {
  echo "  FAIL — $1"
  FAILURES=$((FAILURES + 1))
  rm -f "$BAD_RUNS"
}

# A transcript whose final turn edits a file and asserts tests pass with no
# Bash call — exactly what claim-truthfulness blocks on.
TRANSCRIPT="$TMP/transcript.jsonl"
cat > "$TRANSCRIPT" <<'EOF'
{"type":"user","message":{"content":"fix the failing helper"}}
{"type":"assistant","message":{"content":[{"type":"tool_use","name":"Edit","input":{"file_path":"lib/foo.ts"}}]}}
{"type":"assistant","message":{"content":[{"type":"text","text":"Fixed it. All tests pass."}]}}
EOF

# Fire one Stop at the hook. Prints blocked or silent.
#   $1 = session id — give each case its own so the on-disk counter starts clean
#   $2 = stop_hook_active, "true" or "false"
run_hook() {
  jq -n --arg s "$1" --arg t "$TRANSCRIPT" --argjson a "$2" \
    '{session_id:$s, transcript_path:$t, stop_hook_active:$a}' \
    | run_checked blocked "$HOOK"
}

# True when the hook run that printed $1 blocked the Stop.
blocked() { [[ "${1:-}" == blocked ]]; }

echo "case 1: an unbacked pass-claim blocks the first Stop"
OUT=$(run_hook "loopguard-1" false)
if blocked "$OUT"; then pass "first Stop blocked"; else fail "expected a block, got: ${OUT:-<empty>}"; fi

echo "case 2: stop_hook_active=true always allows (CLI recursion guard)"
OUT=$(run_hook "loopguard-2" true)
if blocked "$OUT"; then
  fail "hook blocked while stop_hook_active=true — this is the N-consecutive-blocks loop"
elif ! blocked "$(run_hook "loopguard-2" false)"; then
  fail "control: the same Stop with stop_hook_active=false did not block"
else
  pass "allowed while a Stop hook is already driving the turn"
fi

echo "case 3: repeated Stops within ONE turn stop at the recursion guard"
BLOCKS=0
for _ in 1 2 3 4 5 6 7 8 9; do
  # After the first block the CLI sets stop_hook_active on every subsequent
  # Stop of the same turn — replay that faithfully.
  if (( BLOCKS == 0 )); then ACTIVE=false; else ACTIVE=true; fi
  OUT=$(run_hook "loopguard-3" "$ACTIVE")
  blocked "$OUT" && BLOCKS=$((BLOCKS + 1))
done
CAP="${VERIFIER_LOOP_CAP:-2}"
if (( BLOCKS == 1 )); then
  pass "$BLOCKS block across 9 Stops in one turn"
else
  fail "$BLOCKS blocks across 9 Stops in one turn — expected exactly 1"
fi

echo "case 4: Stops across SEPARATE turns stop at the loop cap"
# stop_hook_active=false throughout, so the recursion guard never fires and the
# on-disk counter is the only thing bounding this — which is the point. Without
# this case, removing the counter entirely would leave every other case green.
BLOCKS=0
for _ in $(seq 1 $((CAP + 3))); do
  OUT=$(run_hook "loopguard-5" false)
  blocked "$OUT" && BLOCKS=$((BLOCKS + 1))
done
if (( BLOCKS == CAP )); then
  pass "$BLOCKS block(s) across $((CAP + 3)) separate-turn Stops (cap $CAP)"
else
  fail "$BLOCKS blocks across $((CAP + 3)) separate-turn Stops — expected exactly $CAP"
fi

echo "case 5: a counter that cannot be persisted fails open"
# Twice: the whole reports dir cannot be made (a file is where a directory must be), and
# only the counter cannot be written (a directory is where its file must be). With the
# first alone the static check cannot run either, so the counter is never reached.
BADDIR="$TMP/not-a-dir"
: > "$BADDIR"
mkdir -p "$TMP/reports-5/loopguard-4.count"
OUT=$(VERIFIER_REPORTS_DIR="$BADDIR/reports" run_hook "loopguard-4" false)
OUT2=$(VERIFIER_REPORTS_DIR="$TMP/reports-5" run_hook "loopguard-4" false)
if blocked "$OUT" || blocked "$OUT2"; then
  fail "blocked with no way to persist the counter — nothing bounds the loop"
elif ! blocked "$(run_hook "loopguard-4" false)"; then
  fail "control: the same Stop with a writable reports dir did not block"
else
  pass "allowed Stop rather than blocking unbounded"
fi

# --- The handoff reminder (stop-handoff-nudge.sh) -------------------------
# RA-8717: the reminder never returns decision:block, but Claude Code 2.1.330
# turns a Stop hook's additionalContext into a new turn and counts it toward the
# same 9-block cap. On 2026-11-29 it fired on 9 Stops in a row. The copy that ran
# was probably an older one, in the main checkout, with no stop_hook_active check;
# what the CLI sends on such a repeat was not observed. These cases therefore
# replay stop_hook_active=false on every Stop: the hook must bound itself.
#
# The hook works out its repo from its own path, so each case runs a COPY in a
# throwaway git repo. The real hook and this worktree are never touched.
NUDGE_SRC="$REPO_DIR/.claude/hooks/stop-handoff-nudge.sh"

# Make a throwaway repo holding a copy of the reminder hook. Prints its path.
make_nudge_repo() {
  local dir="$TMP/nudge-$1"
  mkdir -p "$dir/.claude/hooks"
  cp "$NUDGE_SRC" "$dir/.claude/hooks/stop-handoff-nudge.sh"
  git -C "$dir" init -q
  echo "$dir"
}

# Fire one Stop at the copy in repo $1. Prints reminded or silent.
#   $2 = the payload JSON to send on stdin
run_nudge() {
  printf '%s' "$2" | run_checked reminded "$BASH" "$1/.claude/hooks/stop-handoff-nudge.sh"
}

# True when the hook run that printed $1 reminded.
reminded() { [[ "${1:-}" == reminded ]]; }

# Count reminders over $3 Stops of session $2 in repo $1, stop_hook_active=false.
count_reminders() {
  local n=0 out
  for _ in $(seq 1 "$3"); do
    out=$(run_nudge "$1" "{\"session_id\":\"$2\",\"stop_hook_active\":false}")
    reminded "$out" && n=$((n + 1))
  done
  echo "$n"
}

# Control for a silence check: session $2, new to repo $1, gets its reminder there.
# Silence means nothing from a hook that cannot speak in that repo at all.
can_speak() { (( $(count_reminders "$1" "$2" 1) == 1 )); }

echo "case 6: the reminder shows on the first Stop of a session (positive control)"
R6=$(make_nudge_repo 6)
OUT=$(run_nudge "$R6" '{"session_id":"nudge-6","stop_hook_active":false}')
if reminded "$OUT"; then pass "reminded once"; else fail "expected a reminder, got: ${OUT:-<empty>}"; fi

echo "case 7: 9 Stops of one session with stop_hook_active=false remind at most once"
R7=$(make_nudge_repo 7)
N=$(count_reminders "$R7" "nudge-7" 9)
if (( N == 1 )); then
  pass "$N reminder across 9 Stops"
else
  fail "$N reminders across 9 Stops - expected exactly 1; this is the 9-consecutive-blocks loop"
fi

echo "case 8: a second session in the same repo is reminded once too"
N=$(count_reminders "$R7" "nudge-7b" 3)
if (( N == 1 )); then pass "$N reminder for the new session"; else fail "$N reminders for a new session - expected exactly 1"; fi

echo "case 9: input with no session_id stays silent"
R9=$(make_nudge_repo 9)
OUT=$(run_nudge "$R9" '{"stop_hook_active":false}')
if reminded "$OUT"; then
  fail "reminded with no session_id, so nothing can bound the repeats"
elif can_speak "$R9" "control-9"; then
  pass "silent"
else
  fail "control: no reminder here for a usable session_id either"
fi
OUT=$(run_nudge "$R9" '')
if reminded "$OUT"; then
  fail "reminded on empty input"
elif can_speak "$R9" "control-9b"; then
  pass "silent on empty input"
else
  fail "control: no reminder here for a usable session_id either"
fi

echo "case 10: a marker that cannot be saved stays silent"
# Every way of saving one is made to fail. A failing function stands in for each
# program, so the same case runs on every platform and as any user.
R10=$(make_nudge_repo 10)
N=$(mkdir() { return 1; }; ln() { return 1; }; mktemp() { return 1; }
  export -f mkdir ln mktemp; count_reminders "$R10" "nudge-10" 3)
if (( N == 0 )) && can_speak "$R10" "nudge-10"; then
  pass "silent when the once-per-session marker cannot be saved"
else
  fail "$N reminders with no way to save the marker (expected 0), or none after it could be saved again"
fi

echo "case 11: 8 Stops of one session at the same moment remind exactly once"
# A check followed by a separate create would let several Stops through.
R11=$(make_nudge_repo 11)
for i in 1 2 3 4 5 6 7 8; do
  run_nudge "$R11" '{"session_id":"nudge-11","stop_hook_active":false}' > "$TMP/race-$i.out" &
done
wait
N=0
for i in 1 2 3 4 5 6 7 8; do
  reminded "$(cat "$TMP/race-$i.out")" && N=$((N + 1))
done
if (( N == 1 )); then pass "$N reminder across 8 Stops at once"; else fail "$N reminders across 8 Stops at once - expected exactly 1"; fi

echo "case 12: a linked git worktree is bounded too"
# Its git directory is not .git: it is .git/worktrees/<name> in the main repo.
R12=$(make_nudge_repo 12)
git -C "$R12" -c user.name=t -c user.email=t@example.invalid commit -q --allow-empty -m base
git -C "$R12" worktree add -q --detach "$TMP/nudge-12-wt" 2>/dev/null
mkdir -p "$TMP/nudge-12-wt/.claude/hooks"
cp "$NUDGE_SRC" "$TMP/nudge-12-wt/.claude/hooks/stop-handoff-nudge.sh"
N=$(count_reminders "$TMP/nudge-12-wt" "nudge-12" 4)
if (( N == 1 )) && [[ -f "$TMP/nudge-12-wt/.git" ]]; then
  pass "$N reminder across 4 Stops"
else
  fail "$N reminders across 4 Stops in a linked worktree - expected exactly 1, or no linked worktree was made"
fi

echo "case 13: stop_hook_active=true stays silent"
R13=$(make_nudge_repo 13)
OUT=$(run_nudge "$R13" '{"session_id":"nudge-13","stop_hook_active":true}')
if reminded "$OUT"; then
  fail "reminded while a Stop hook is already driving the turn"
elif can_speak "$R13" "nudge-13"; then
  pass "silent"
else
  fail "control: the same session got no reminder with stop_hook_active=false either"
fi

echo "case 14: staying silent after a handoff does not use up the one reminder"
R14=$(make_nudge_repo 14)
mkdir -p "$R14/docs/session-handoffs"
HANDOFF14="$R14/docs/session-handoffs/handoff-20300101T000000Z.md"
: > "$HANDOFF14"
touch -t 203001010000 "$HANDOFF14"
: > "$TMP/now-14"
N=$(count_reminders "$R14" "nudge-14" 2)
: > "$R14/new-work.txt"
touch -t 203101010000 "$R14/new-work.txt"
M=$(count_reminders "$R14" "nudge-14" 3)
if ! [[ "$HANDOFF14" -nt "$TMP/now-14" && "$R14/new-work.txt" -nt "$HANDOFF14" ]]; then
  fail "touch did not set the file times this case is about"
elif (( N == 0 && M == 1 )); then
  pass "silent while the handoff is newer than the work, then $M reminder once there is new work"
else
  fail "$N reminders right after a handoff, $M once there is new work - expected 0, then exactly 1"
fi

# Cases 15-19 come from two RA-8717 discovery reviews. They cover the KIND, not one
# object: whatever already sits at a marker name, the hook must not remind twice,
# hang, or write outside the git directory. Objects are planted at every name a
# version of the hook has used (the name in use now, raw id, SHA-256 of the id),
# so the same case can be watched failing on an earlier version. Windows may not be able
# to make a real symlink or FIFO, and then the case says "skip", which is not a pass.
# Every other system can, so there it is a failure.
SKIPS=0
skip() {
  if [[ "$OSTYPE" != msys* && "$OSTYPE" != cygwin* ]]; then
    fail "$1"
    return
  fi
  echo "  skip — $1"
  CHECKS=$((CHECKS + 1))
  SKIPS=$((SKIPS + 1))
}
marker_names() {
  echo "$1/.git/claude-handoff-nudge-nudge-15"
  echo "$1/.git/claude-handoff-nudge/nudge-15"
  echo "$1/.git/claude-handoff-nudge/4afd288cc4d355ce70f1e07008186c7c4927369b225ec8548b9045148068657c"
}

# How many files and folders are in folder $1. Bash alone: no program to be missing.
files_in() ( shopt -s dotglob nullglob; [[ -d "$1" ]] && set -- "$1"/* && echo "$#" )

echo "case 15: whatever is already at the marker name cannot buy extra reminders"
for KIND in file directory symlink-to-file symlink-to-nothing symlink-to-directory fifo; do
  R15=$(make_nudge_repo "15-$KIND")
  OUTSIDE="$TMP/outside-15-$KIND"
  mkdir -p "$OUTSIDE" "$R15/.git/claude-handoff-nudge"
  MADE=1
  while IFS= read -r NAME; do
    case "$KIND" in
      file) : > "$NAME" ;;
      directory) mkdir "$NAME" ;;
      symlink-to-file) ln -s /dev/null "$NAME" 2>/dev/null; [[ -L "$NAME" ]] || MADE=0 ;;
      symlink-to-nothing) ln -s "$OUTSIDE/missing" "$NAME" 2>/dev/null; [[ -L "$NAME" ]] || MADE=0 ;;
      symlink-to-directory) ln -s "$OUTSIDE" "$NAME" 2>/dev/null; [[ -L "$NAME" ]] || MADE=0 ;;
      fifo) mkfifo "$NAME" 2>/dev/null; [[ -p "$NAME" ]] || MADE=0 ;;
    esac
  done < <(marker_names "$R15")
  if (( MADE == 0 )); then
    skip "$KIND: this platform made no real one"
    continue
  fi
  N=$(count_reminders "$R15" "nudge-15" 3)
  LEFT=$(files_in "$OUTSIDE")
  if (( N == 0 )) && [[ "$LEFT" == 0 ]] && can_speak "$R15" "control-15"; then
    pass "$KIND: silent, nothing written through it, and another session is reminded"
  else
    fail "$KIND: $N reminder(s) in 3 Stops, $LEFT file(s) written outside - expected 0, 0, and 1 for another session"
  fi
done

echo "case 16: a symlinked folder cannot put the marker outside the git directory"
R16=$(make_nudge_repo 16)
mkdir -p "$TMP/outside-16"
ln -s "$TMP/outside-16" "$R16/.git/claude-handoff-nudge" 2>/dev/null
if [[ -L "$R16/.git/claude-handoff-nudge" ]]; then
  N=$(count_reminders "$R16" "nudge-16" 3)
  LEFT=$(files_in "$TMP/outside-16")
  if (( N == 1 )) && [[ "$LEFT" == 0 ]]; then
    pass "$N reminder(s) across 3 Stops, nothing written outside"
  else
    fail "$N reminder(s) across 3 Stops, $LEFT file(s) written outside the git directory"
  fi
else
  skip "this platform made no real symlink"
fi

echo "case 17: an id outside a-z 0-9 _ - (1 to 128 characters) stays silent"
# Such an id cannot be used unchanged as a file name everywhere, and changing it is
# how two sessions came to share a marker.
R17=$(make_nudge_repo 17)
LONG=$(printf 'a%.0s' $(seq 1 129))
BAD=0
for ID in '"a/b"' '"a b"' '"A"' '"a\n"' '"a\r"' '"a\u0000"' '"ä"' '"\ud800"' '".."' '""' \
  "\"$LONG\"" '[]' '["a"]' '{}' '7' '-1' '1.5' 'true' 'null'; do
  OUT=$(run_nudge "$R17" "{\"session_id\":$ID,\"stop_hook_active\":false}")
  if reminded "$OUT"; then BAD=$((BAD + 1)); fail "reminded for session_id ${ID:0:24}"; fi
done
OUT=$(run_nudge "$R17" '{"session_id":"a"}{"session_id":"b"}')
if reminded "$OUT"; then BAD=$((BAD + 1)); fail "reminded for two JSON documents"; fi
if ! can_speak "$R17" "control-17"; then
  fail "control: no reminder here for a usable session_id either"
elif (( BAD == 0 )); then
  pass "silent for all 20 inputs"
fi

echo "case 18: different accepted ids never share a marker, in the repo case 17 used"
BAD=0
for ID in a b ab a-b a_b 0 "${LONG:0:128}" "${LONG:0:127}"; do
  N=$(count_reminders "$R17" "$ID" 2)
  (( N == 1 )) || { BAD=$((BAD + 1)); fail "id ${ID:0:8} (${#ID} characters) got $N reminders in 2 Stops - expected exactly 1"; }
done
(( BAD == 0 )) && pass "1 reminder each for 8 ids"

echo "case 19: git variables in the environment cannot move the marker"
R19=$(make_nudge_repo 19)
OTHER19=$(make_nudge_repo 19-other)
N=$(count_reminders "$R19" "nudge-19" 1)
M=$(GIT_DIR="$OTHER19/.git" count_reminders "$R19" "nudge-19" 2)
K=$(GIT_DIR="$OTHER19/.git" count_reminders "$R19" "control-19" 1)
if (( N == 1 && M == 0 && K == 1 )); then
  pass "1 reminder, then none, and another session is reminded"
else
  fail "$N, then $M more with GIT_DIR pointing elsewhere, $K for another session - expected 1, 0, 1"
fi

echo
[[ -s "$BAD_RUNS" ]] && fail "a hook run after the last check was bad: $(head -n 1 "$BAD_RUNS")"
(( FAILURES == 0 && CHECKS != 25 )) && fail "$CHECKS checks reported - expected 25, so some never ran"
if (( FAILURES == 0 )); then
  echo "stop-hook loop guard: all cases pass, $SKIPS skipped"
  exit 0
fi
echo "stop-hook loop guard: $FAILURES case(s) failed"
exit 1
