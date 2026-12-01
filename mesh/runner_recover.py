"""Local self-heal when this node's mesh runner stops polling (RA-8406).

The server watchdog pages a human with "Restart it with mesh/bootstrap.sh", but
nothing on the node acted on that. Heartbeat keeps posting while the runner
breadcrumb goes stale, so claims stay locked on a dead runner and Test 4 fails.

This module runs inside the heartbeat loop: after `runner_down` is true for
MESH_RECOVER_CYCLES consecutive heartbeats, it runs bootstrap once; if the
runner is still down on the next cycle, it releases this host's open claims so
the server requeues them ("back in the queue").
"""
from __future__ import annotations

import json
import os
import socket
import subprocess
import time
import urllib.error
import urllib.request
from pathlib import Path
from typing import Callable

import node_health
from env_file import from_env_file as _from_env_file, resolve_key


PI_CEO_API_URL = (
    os.environ.get("PI_CEO_API_URL")
    or _from_env_file("PI_CEO_API_URL")
    or "https://pi-dev-ops-production.up.railway.app"
)
PI_CEO_SECRET = resolve_key("PI_CEO_API_KEY")
HOST = socket.gethostname().split(".")[0]
MESH_RUNNER_STATE = os.environ.get(
    "MESH_RUNNER_STATE", os.path.expanduser("~/.claude/mesh-runner-state.json"))
RECOVER_STATE = Path(os.environ.get(
    "MESH_RECOVER_STATE", os.path.expanduser("~/.claude/mesh-runner-recover-state.json")))
RECOVER_CYCLES = int(os.environ.get("MESH_RECOVER_CYCLES", "2"))
BOOTSTRAP_COOLDOWN_S = float(os.environ.get("MESH_BOOTSTRAP_COOLDOWN_S", "3600"))
BOOTSTRAP_TIMEOUT_S = int(os.environ.get("MESH_BOOTSTRAP_TIMEOUT_S", "600"))
MESH_DIR = Path(__file__).resolve().parent


def _api(method: str, path: str, body=None) -> dict:
    if not PI_CEO_SECRET:
        return {"error": "PI_CEO_API_KEY missing"}
    url = f"{PI_CEO_API_URL.rstrip('/')}{path}"
    data = json.dumps(body).encode() if body is not None else None
    req = urllib.request.Request(
        url, data=data, method=method,
        headers={"Content-Type": "application/json", "X-Pi-CEO-Secret": PI_CEO_SECRET},
    )
    try:
        with urllib.request.urlopen(req, timeout=30) as response:
            return json.loads(response.read() or "{}")
    except urllib.error.HTTPError as exc:
        return {"error": f"HTTP {exc.code}", "detail": exc.read()[:200].decode(errors="replace")}
    except Exception as exc:  # noqa: BLE001
        return {"error": str(exc)}


def _load_state() -> dict:
    try:
        with open(RECOVER_STATE) as fh:
            data = json.loads(fh.read())
        return data if isinstance(data, dict) else {}
    except (OSError, ValueError):
        return {}


def _save_state(data: dict) -> None:
    try:
        RECOVER_STATE.parent.mkdir(parents=True, exist_ok=True)
        RECOVER_STATE.write_text(json.dumps({**data, "ts": int(time.time())}))
    except OSError:
        pass


def _bootstrap_script() -> Path:
    explicit = os.environ.get("MESH_BOOTSTRAP", "").strip()
    if explicit:
        return Path(explicit).expanduser()
    return MESH_DIR / "bootstrap.sh"


def run_bootstrap() -> tuple[bool, str]:
    script = _bootstrap_script()
    if not script.is_file():
        return False, f"bootstrap missing: {script}"
    try:
        proc = subprocess.run(
            ["bash", str(script)],
            cwd=str(script.resolve().parent.parent),
            capture_output=True,
            text=True,
            timeout=BOOTSTRAP_TIMEOUT_S,
        )
        detail = (proc.stderr or proc.stdout or "").strip()[:400]
        return proc.returncode == 0, detail or f"exit {proc.returncode}"
    except subprocess.TimeoutExpired:
        return False, f"bootstrap timed out after {BOOTSTRAP_TIMEOUT_S}s"
    except Exception as exc:  # noqa: BLE001
        return False, str(exc)


def release_open_claims() -> list[str]:
    """Release every claimed/working row on this host; return requeued linear_ids."""
    fleet = _api("GET", "/api/mesh/fleet")
    if not isinstance(fleet, dict) or fleet.get("error") or fleet.get("degraded"):
        return []
    claims = fleet.get("claims") if isinstance(fleet.get("claims"), list) else []
    released: list[str] = []
    for row in claims:
        if not isinstance(row, dict):
            continue
        if row.get("machine") != HOST:
            continue
        if row.get("state") not in ("claimed", "working"):
            continue
        linear_id = row.get("linear_id")
        claim_id = row.get("id")
        if not (linear_id and claim_id):
            continue
        result = _api("POST", "/api/mesh/claim/update", {
            "linear_id": linear_id,
            "claim_id": claim_id,
            "host": HOST,
            "state": "failed",
            "error_code": "runner_down",
        })
        if not result.get("error"):
            released.append(str(linear_id))
    return released


def maybe_recover(
    agents: list,
    *,
    down: Callable[[str, list], bool] = node_health.runner_down,
    now: Callable[[], float] = time.time,
    state_path: str | None = None,
) -> dict | None:
    state_path = state_path or os.environ.get(
        "MESH_RUNNER_STATE", os.path.expanduser("~/.claude/mesh-runner-state.json"))
    """One heartbeat tick. Returns a log record when an action was taken."""
    if not down(state_path, agents, now=now):
        _save_state({"down_cycles": 0, "bootstrapped_at": _load_state().get("bootstrapped_at")})
        return None

    state = _load_state()
    cycles = int(state.get("down_cycles") or 0) + 1
    bootstrapped_at = state.get("bootstrapped_at")
    record: dict = {"host": HOST, "down_cycles": cycles, "action": None}

    if cycles < RECOVER_CYCLES:
        _save_state({"down_cycles": cycles, "bootstrapped_at": bootstrapped_at})
        return record

    # Second consecutive runner-down heartbeat: bootstrap once per cooldown window.
    if not bootstrapped_at or now() - float(bootstrapped_at) > BOOTSTRAP_COOLDOWN_S:
        ok, detail = run_bootstrap()
        record.update(action="bootstrap", bootstrap_ok=ok, detail=detail)
        _save_state({"down_cycles": cycles, "bootstrapped_at": now()})
        return record

    # Already bootstrapped this outage and still down: requeue this host's claims once.
    if not state.get("requeued"):
        released = release_open_claims()
        record.update(action="requeue", released=released)
        _save_state({"down_cycles": cycles, "bootstrapped_at": bootstrapped_at, "requeued": True})
        return record

    _save_state({"down_cycles": cycles, "bootstrapped_at": bootstrapped_at, "requeued": True})
    return record