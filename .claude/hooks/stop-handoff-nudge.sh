#!/usr/bin/env bash
# stop-handoff-nudge.sh — nudge toward /session-handoff on Stop.
#
# Runs ALONGSIDE (not instead of) stop-verifier.sh — Claude Code fires every
# registered Stop hook. This hook never returns decision:block and never runs
# session-handoff itself: a hook can only inject text via additionalContext, it
# cannot force a skill/slash-command to run (Claude Code hooks have no such
# mechanism). The running session reads the nudge and decides whether to run
# /session-handoff before actually stopping. This is a NUDGE, not a guarantee.
#
# Once per session (RA-8717): Claude Code 2.1.330 turns a Stop hook's
# additionalContext into a NEW TURN and counts it toward its 9-block cap, so
# every reminder ends in another Stop. On 2026-11-29 that gave 9 reminders in a
# row. So this hook bounds itself and does not rely on stop_hook_active alone: it
# reminds at most once per session_id, and only if this run made the marker for it
# (an empty directory, named by the id, in the worktree's git directory). No usable
# session_id, or no marker made, means silence: a missed reminder is cheap, an
# unbounded loop is not.
#
# Dedup: stays SILENT when the latest handoff is already newer than every
# un-handed-off change in the working tree — so an idle, already-handed-off
# session isn't pestered on every Stop. It only nudges when there's new work
# since the last handoff (or no handoff exists yet).
#
# Escape hatch: set CLAUDE_HANDOFF_NUDGE_SKIP=1 to silence this hook (e.g. for
# rapid iteration loops where a handoff on every Stop is noise).
#
# Stdin:  Stop-hook payload JSON (read for session_id and stop_hook_active)
# Stdout: additionalContext JSON, or nothing
# Exit:   ALWAYS 0 (never blocks Stop)

set -uo pipefail

if [[ "${CLAUDE_HANDOFF_NUDGE_SKIP:-}" == "1" ]]; then
  exit 0
fi

# The session this Stop belongs to, or nothing. jq is the one reader of the payload
# and prints an id only when the payload is exactly one object, no Stop hook is
# already driving the turn, and the id is a string of 1 to 128 characters from
# a-z 0-9 _ - (Claude Code ids are lower-case UUIDs). Such an id is used unchanged as
# a file name on every platform, so two ids can never become one name. Anything else
# stays silent. The cat drains what jq left unread, so the writer never sees EPIPE.
SESSION_ID=$(
  jq -rs '
    if length == 1 and (.[0] | type) == "object" then .[0] else empty end
    | select((.stop_hook_active // false) == false)
    | .session_id
    | select(type == "string")
    | select(length >= 1 and length <= 128)
    | select(explode | all(
        (. >= 97 and . <= 122) or (. >= 48 and . <= 57) or . == 45 or . == 95))
  ' 2>/dev/null
  cat >/dev/null 2>&1
)
# A Windows jq ends its line with CR. No accepted id contains one.
SESSION_ID="${SESSION_ID%$'\r'}"
if [[ -z "$SESSION_ID" ]]; then
  exit 0
fi

# Only this file's own path decides the repo: an inherited CDPATH or git variable
# must not move the marker from one Stop to the next.
unset CDPATH GIT_DIR GIT_WORK_TREE GIT_COMMON_DIR
REPO_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"

# --- Dedup guard: skip if we already handed off and nothing changed since ---
# If a handoff exists and no working-tree change (excluding the handoff dir and
# gate logs themselves) is newer than it, the session is idle post-handoff —
# stay silent rather than re-nudge every Stop.
LATEST_HANDOFF=$(ls -t "$REPO_DIR/docs/session-handoffs"/handoff-*.md 2>/dev/null | head -1)
if [[ -n "$LATEST_HANDOFF" ]]; then
  NEWER_WORK=$(cd "$REPO_DIR" && git status --porcelain 2>/dev/null \
    | cut -c4- \
    | grep -vE '^(docs/session-handoffs/|\.handoff-logs/)' \
    | while IFS= read -r f; do
        [[ -n "$f" && -e "$f" && "$f" -nt "$LATEST_HANDOFF" ]] && { echo x; break; }
      done)
  [[ -z "$NEWER_WORK" ]] && exit 0
fi

# --- Once per session: the marker is what bounds the reminder (RA-8717) ---
# It lives in the worktree's own git directory, so it is never committed and each
# worktree keeps its own. Plain mkdir (no -p) is the whole check: in one step it
# makes exactly this name or fails. It fails if ANYTHING is already there (a file, a
# directory, a FIFO, a symlink to anything), never opens or follows it, and lets one
# of two Stops at the same moment through. Save BEFORE reminding; if this run did not
# make the marker, stay silent rather than remind with nothing to stop the next one.
WORKTREE_GIT_DIR=$(git -C "$REPO_DIR" rev-parse --absolute-git-dir 2>/dev/null) || exit 0
mkdir "$WORKTREE_GIT_DIR/claude-handoff-nudge-$SESSION_ID" 2>/dev/null || exit 0

# The Phase 0 gate (scripts/handoff-loop.sh) now ships in this repo. If it is
# ever removed or loses its exec bit, say so in the nudge so the session doesn't
# assume a gate ran when it couldn't.
GATE_NOTE=""
if [[ ! -x "$REPO_DIR/scripts/handoff-loop.sh" ]]; then
  GATE_NOTE=" Note: scripts/handoff-loop.sh is missing or not executable, so session-handoff's Phase 0 gate cannot run — write the handoff anyway using whatever verification actually ran this session."
fi

jq -n --arg ctx "Before this session ends, consider running /session-handoff — it gates the tree via scripts/handoff-loop.sh and records what was done, what shipped, and where the next session picks up (written to docs/session-handoffs/).${GATE_NOTE}" \
  '{hookSpecificOutput: {hookEventName: "Stop", additionalContext: $ctx}}'

exit 0
