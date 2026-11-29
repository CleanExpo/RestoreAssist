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
# reminds at most once per session_id, keeping a marker in the worktree's git
# directory (a regular file named by a SHA-256 of the id, created by hard link).
# No session_id, or no way to save the marker, means silence: a missed reminder
# is cheap, an unbounded loop is not.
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

# Drain stdin so the writing hook never sees EPIPE, and stay silent when a Stop
# hook already blocked this turn: the nudge was injected on the first Stop and
# repeating it on every re-stop is pure noise.
PAYLOAD=$(cat 2>/dev/null || true)
if [[ "$(echo "$PAYLOAD" | jq -r '.stop_hook_active // false' 2>/dev/null || echo false)" == "true" ]]; then
  exit 0
fi

# The session this Stop belongs to. No session, no way to bound the reminder:
# stay silent. The marker is named by a SHA-256 of the exact id, so two different
# ids never share a marker and no id character can shape the path. A Windows jq
# may end the line with CR; drop it so every Stop of a session hashes the same.
SESSION_ID=$(echo "$PAYLOAD" | jq -r '.session_id // empty' 2>/dev/null)
SESSION_ID="${SESSION_ID%$'\r'}"
if [[ -z "$SESSION_ID" ]]; then
  exit 0
fi
# Stock macOS may have shasum and no sha256sum.
SESSION_KEY=$(printf '%s' "$SESSION_ID" | sha256sum 2>/dev/null) ||
  SESSION_KEY=$(printf '%s' "$SESSION_ID" | shasum -a 256 2>/dev/null) || exit 0
SESSION_KEY="${SESSION_KEY:0:64}"
if [[ ! "$SESSION_KEY" =~ ^[0-9a-f]{64}$ ]]; then
  exit 0
fi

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
# It lives in the worktree's own git directory, so it is never committed and
# each worktree keeps its own. Save it BEFORE reminding; if it cannot be saved,
# stay silent rather than remind with nothing to stop the next repeat.
GIT_DIR=$(git -C "$REPO_DIR" rev-parse --absolute-git-dir 2>/dev/null) || exit 0
MARK_DIR="$GIT_DIR/claude-handoff-nudge"
MARK="$MARK_DIR/$SESSION_KEY"
# A symlinked marker folder would put the marker outside the git directory.
[[ -L "$MARK_DIR" ]] && exit 0
mkdir -p "$MARK_DIR" 2>/dev/null || exit 0
[[ -d "$MARK_DIR" && ! -L "$MARK_DIR" ]] || exit 0
# Make a fresh regular file, then hard-link it to the marker name. ln never opens
# or follows what is already at that name (a file, a symlink, a FIFO) and fails if
# anything is there, so "check it is absent" and "create it" are one step and two
# Stops at the same moment cannot both remind.
TMP_MARK=$(mktemp "$MARK_DIR/.new.XXXXXX" 2>/dev/null) || exit 0
if ! ln "$TMP_MARK" "$MARK" 2>/dev/null; then
  rm -f "$TMP_MARK"
  exit 0
fi
rm -f "$TMP_MARK"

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
