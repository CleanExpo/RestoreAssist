#!/usr/bin/env bash
# RA-8406 — fail if Pi-CEO deploy bundle is incomplete before a mesh PR merges.
set -euo pipefail
ROOT=$(git rev-parse --show-toplevel)
BUNDLE="$ROOT/mesh/deploy/pi-ceo"
required=(
  "$BUNDLE/README.md"
  "$BUNDLE/mesh_reaper.py"
  "$BUNDLE/mesh_requeue_runner_down.patch.md"
  "$BUNDLE/routes_mesh_inline_reap.snippet.txt"
)
for f in "${required[@]}"; do
  if [ ! -f "$f" ]; then
    echo "RA-8406 bundle missing: $f" >&2
    exit 1
  fi
done
echo "RA-8406 Pi-CEO deploy bundle: OK"