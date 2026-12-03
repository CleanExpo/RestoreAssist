## Summary

Node-side mesh **runner-down** self-heal for Phills-MacBook-Pro: vendored `mesh/`
with `runner_recover.py`, heartbeat integration, and Pi-CEO **deploy bundle**
(`mesh/deploy/pi-ceo/`).

## Linear

https://linear.app/unite-group/issue/RA-8406

## Branch tip

`feature/ra-8406-red-mesh-runner-macbook-pro` (4 commits ahead of `main`)

## Dual deploy (required for acceptance)

| Target | What |
|--------|------|
| **RestoreAssist PR** | `mesh/` + `tests/mesh/` + docs |
| **Pi-Dev-Ops PR** | Copy `mesh/deploy/pi-ceo/` per README, deploy Pi-CEO Railway |

## Test plan

- [ ] CI: `.github/workflows/mesh-node-tests.yml` (bundle check + node pytest)
- [ ] Local: `PYTHONPATH=mesh python3 -m pytest tests/mesh/test_runner_recover_node.py -q`
- [ ] Pi-Dev-Ops: `tests/test_mesh_runner_recover_ra8406.py` after server deploy
- [ ] MacBook: `mesh/bootstrap.sh`; runner poll advances; stuck claims requeued with issue ids on Linear

## Ops blockers (Phil)

`PI_CEO_API_KEY`, `PI_CEO_API_URL`, `MESH_REPO_DIR`, `MESH_AGENT_CMD`, one-time MacBook bootstrap, Railway deploy approval.