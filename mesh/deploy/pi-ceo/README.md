# Pi-CEO deploy bundle — RA-8406

Copy these into the **Pi-Dev-Ops** repo (`CleanExpo/Pi-Dev-Ops`), then deploy Pi-CEO Railway.

| File | Action |
|------|--------|
| `mesh_reaper.py` | Replace `app/server/mesh_reaper.py` |
| `mesh_requeue_runner_down.patch.md` | Apply `_comment()` change in `app/server/mesh_requeue.py` |
| `routes_mesh_inline_reap.snippet.txt` | In `app/server/routes/mesh.py` `_reap_sweep_best_effort`, call `release_runner_down` before stale reap |

Add `runner_down` to `_ERROR_CODES` in `app/server/mesh_run_record.py` (see patch doc).

Node-side mesh is vendored at repo root `mesh/` on RestoreAssist branch
`feature/ra-8406-red-mesh-runner-macbook-pro`.