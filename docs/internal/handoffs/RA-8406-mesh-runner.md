# RA-8406 — mesh runner self-heal (Phills-MacBook-Pro)

## Root cause

The fleet heartbeat daemon stayed healthy while the mesh **work runner** stopped
updating its poll breadcrumb. The server flagged `runner-down` and filed Linear
tickets, but nothing on the node restarted the runner or returned stuck claims to
the queue. The stale-claim reaper also treated a fresh heartbeat as “machine
alive”, so claims stayed locked on the dead runner.

## Fix (this branch)

**Node (`mesh/`)**

- `mesh/runner_recover.py` — after two consecutive `runner-down` heartbeats, run
  `mesh/bootstrap.sh` once; if still down, fail-release open claims via the mesh
  API (`error_code: runner_down`) so Linear gets the “back in the queue” comment.
- `mesh/heartbeat.py` — invoke `runner_recover.maybe_recover()` each loop tick.

**Server (Pi-Dev-Ops — deploy with Pi-CEO)**

Mirror these paths from the sibling `Pi-Dev-Ops` checkout at the same commit:

- `app/server/mesh_reaper.py` — `machine_protects_claims`, `release_runner_down`
- `app/server/mesh_run_record.py` — add `runner_down` error code
- `app/server/routes/mesh.py` — inline reap sweep calls `release_runner_down`

## QA audit improvements (5193f16ed+)

- Recovery state fully clears when polling resumes (no stuck `requeued`).
- Kickstart → `bootstrap.sh --runner-only` → full bootstrap → requeue pipeline.
- Failed bootstrap retries after `MESH_BOOTSTRAP_RETRY_S` (300s), not blocked for 1h.
- Claims released via `GET /api/mesh/claims?machine=` (not whole fleet parse).
- Heartbeat logs `operator_hint`, `breadcrumb_age_s`, and explicit `action` values.
- `mesh/bootstrap.sh --runner-only` for fast macOS launchd runner reload (~45s cap).

## Verification

```bash
# RestoreAssist (node-side, no Pi-CEO)
cd restore-assist && PYTHONPATH=mesh python3 -m pytest tests/mesh/test_runner_recover_node.py -q

# Pi-Dev-Ops venv (full stack)
cd /path/to/Pi-Dev-Ops && . .venv/bin/activate
python3 -m pytest tests/test_mesh_runner_recover_ra8406.py tests/test_mesh_runner_watchdog.py -q
```

On the MacBook after deploy: `mesh/bootstrap.sh`, then confirm fleet status
moves off `runner-down` and poll timestamps advance.

## Acceptance mapping

1. Runner polling — bootstrap + launchd reload from local watchdog.
2. Watchdog — two heartbeat cycles → bootstrap once → requeue if still down.
3. Requeue evidence — server `release_runner_down` + failed claim comment with
   issue ids (Linear).