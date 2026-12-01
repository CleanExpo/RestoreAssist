"""Local self-heal when this node's mesh runner stops polling (RA-8406).

The server watchdog pages a human with "Restart it with mesh/bootstrap.sh", but
nothing on the node acted on that. Heartbeat keeps posting while the runner
breadcrumb goes stale, so claims stay locked on a dead runner and Test 4 fails.

This module runs inside the heartbeat loop: after `runner_down` is true for
MESH_RECOVER_CYCLES consecutive heartbeats, it tries a fast launchd runner
restart, then one bootstrap pass, then releases open claims so the server
can put tickets back in the queue ("back in the queue").
"""
from __future__ import annotations

import json
import os
import socket
import subprocess
import sys
import time
import urllib.error
import urllib.parse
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
RECOVER_STATE = Path(os.environ.get(
    "MESH_RECOVER_STATE", os.path.expanduser("~/.claude/mesh-runner-recover-state.json")))
RECOVER_CYCLES = int(os.environ.get("MESH_RECOVER_CYCLES", "2"))
BOOTSTRAP_COOLDOWN_S = float(os.environ.get("MESH_BOOTSTRAP_COOLDOWN_S", "3600"))
BOOTSTRAP_RETRY_S = float(os.environ.get("MESH_BOOTSTRAP_RETRY_S", "300"))
BOOTSTRAP_TIMEOUT_S = int(os.environ.get("MESH_BOOTSTRAP_TIMEOUT_S", "600"))
RUNNER_ONLY_TIMEOUT_S = int(os.environ.get("MESH_RUNNER_ONLY_TIMEOUT_S", "45"))
KICKSTART_TIMEOUT_S = int(os.environ.get("MESH_KICKSTART_TIMEOUT_S", "20"))
MESH_DIR = Path(__file__).resolve().parent


def _mesh_runner_state_path() -> str:
    return os.environ.get(
        "MESH_RUNNER_STATE", os.path.expanduser("~/.claude/mesh-runner-state.json"))


def _host_matches(machine: str | None) -> bool:
    if not machine:
        return False
    return machine.casefold() == HOST.casefold()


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
        return {
            "error": f"HTTP {exc.code}",
            "detail": exc.read()[:200].decode(errors="replace"),
        }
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


def _clear_recovery_state() -> None:
    _save_state({
        "down_cycles": 0,
        "kick_attempted": False,
        "runner_only_tried": False,
        "full_bootstrap_tried": False,
        "bootstrapped_at": None,
        "bootstrap_ok": None,
        "requeued": False,
    })


def _bootstrap_script() -> Path:
    explicit = os.environ.get("MESH_BOOTSTRAP", "").strip()
    if explicit:
        return Path(explicit).expanduser()
    return MESH_DIR / "bootstrap.sh"


def kickstart_runner() -> tuple[bool, str]:
    """Fast path: reload only the mesh runner launchd job (macOS)."""
    if sys.platform != "darwin":
        return False, "kickstart skipped (not macOS)"
    plist = Path.home() / "Library/LaunchAgents/com.unite-group.mesh-runner.plist"
    if not plist.is_file():
        return False, "runner plist missing"
    uid = os.getuid()
    label = "com.unite-group.mesh-runner"
    try:
        bootout = subprocess.run(
            ["launchctl", "bootout", f"gui/{uid}", str(plist)],
            capture_output=True, text=True, timeout=KICKSTART_TIMEOUT_S,
        )
        if bootout.returncode != 0:
            subprocess.run(
                ["launchctl", "unload", str(plist)],
                capture_output=True, text=True, timeout=KICKSTART_TIMEOUT_S,
            )
        boot = subprocess.run(
            ["launchctl", "bootstrap", f"gui/{uid}", str(plist)],
            capture_output=True, text=True, timeout=KICKSTART_TIMEOUT_S,
        )
        if boot.returncode == 0:
            return True, "launchctl bootstrap ok"
        load = subprocess.run(
            ["launchctl", "load", str(plist)],
            capture_output=True, text=True, timeout=KICKSTART_TIMEOUT_S,
        )
        ok = load.returncode == 0
        detail = (load.stderr or load.stdout or "").strip()[:200]
        return ok, detail or f"launchctl load exit {load.returncode}"
    except subprocess.TimeoutExpired:
        return False, f"kickstart timed out after {KICKSTART_TIMEOUT_S}s"
    except Exception as exc:  # noqa: BLE001
        return False, str(exc)


def run_bootstrap(*, runner_only: bool = False) -> tuple[bool, str]:
    script = _bootstrap_script()
    if not script.is_file():
        return False, f"bootstrap missing: {script}"
    args = ["bash", str(script)]
    if runner_only:
        args.append("--runner-only")
    timeout = RUNNER_ONLY_TIMEOUT_S if runner_only else BOOTSTRAP_TIMEOUT_S
    try:
        proc = subprocess.run(
            args,
            cwd=str(script.resolve().parent.parent),
            capture_output=True,
            text=True,
            timeout=timeout,
        )
        detail = (proc.stderr or proc.stdout or "").strip()[:400]
        return proc.returncode == 0, detail or f"exit {proc.returncode}"
    except subprocess.TimeoutExpired:
        return False, f"bootstrap timed out after {timeout}s"
    except Exception as exc:  # noqa: BLE001
        return False, str(exc)


def release_open_claims() -> list[str]:
    """Release every claimed/working row on this host; return requeued linear_ids."""
    path = f"/api/mesh/claims?machine={urllib.parse.quote(HOST)}"
    resp = _api("GET", path)
    if not isinstance(resp, dict) or resp.get("error"):
        return []
    if resp.get("degraded"):
        return []
    claims = resp.get("claims") if isinstance(resp.get("claims"), list) else []
    released: list[str] = []
    errors: list[str] = []
    for row in claims:
        if not isinstance(row, dict):
            continue
        if not _host_matches(row.get("machine")):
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
        if result.get("error"):
            errors.append(str(linear_id))
        else:
            released.append(str(linear_id))
    if errors and not released:
        return []
    return released


def _breadcrumb_age(state_path: str, now: float) -> float | None:
    try:
        with open(state_path) as fh:
            data = json.loads(fh.read())
        return now - float(data.get("ts") or 0)
    except (OSError, ValueError, TypeError):
        return None


def maybe_recover(
    agents: list,
    *,
    down: Callable[[str, list], bool] = node_health.runner_down,
    now: Callable[[], float] = time.time,
    state_path: str | None = None,
) -> dict | None:
    """One heartbeat tick. Returns a log record when recovery state advances."""
    state_path = state_path or _mesh_runner_state_path()
    ts = now()

    if not down(state_path, agents, now=now):
        prev = _load_state()
        if int(prev.get("down_cycles") or 0) > 0 or prev.get("requeued") or prev.get("kick_attempted"):
            _clear_recovery_state()
            return {"host": HOST, "action": "recovered", "message": "runner polling again"}
        return None

    state = _load_state()
    cycles = int(state.get("down_cycles") or 0) + 1
    record: dict = {
        "host": HOST,
        "down_cycles": cycles,
        "breadcrumb_age_s": _breadcrumb_age(state_path, ts),
        "action": None,
        "operator_hint": (
            "Mesh runner has not polled for 15+ min. Heartbeat will try kickstart, "
            "then mesh/bootstrap.sh, then requeue open claims."
        ),
    }

    if cycles < RECOVER_CYCLES:
        _save_state({**state, "down_cycles": cycles})
        record["action"] = "watch"
        return record

    if not state.get("kick_attempted"):
        ok, detail = kickstart_runner()
        record.update(action="kickstart", kickstart_ok=ok, detail=detail)
        _save_state({**state, "down_cycles": cycles, "kick_attempted": True,
                     "last_kick_detail": detail})
        return record

    bootstrapped_at = state.get("bootstrapped_at")
    bootstrap_ok = state.get("bootstrap_ok")
    can_retry = (
        bootstrapped_at is None
        or (bootstrap_ok is False and ts - float(bootstrapped_at) >= BOOTSTRAP_RETRY_S)
    )

    if not state.get("runner_only_tried") and can_retry:
        ok, detail = run_bootstrap(runner_only=True)
        record.update(action="bootstrap_runner_only", bootstrap_ok=ok, detail=detail)
        _save_state({**state, "down_cycles": cycles, "kick_attempted": True,
                     "runner_only_tried": True, "bootstrapped_at": ts,
                     "bootstrap_ok": ok, "last_bootstrap_detail": detail})
        return record

    if (state.get("runner_only_tried") and bootstrap_ok is False
            and not state.get("full_bootstrap_tried") and can_retry):
        ok, detail = run_bootstrap(runner_only=False)
        record.update(action="bootstrap_full", bootstrap_ok=ok, detail=detail)
        _save_state({**state, "down_cycles": cycles, "full_bootstrap_tried": True,
                     "bootstrapped_at": ts, "bootstrap_ok": ok, "last_bootstrap_detail": detail})
        return record

    if state.get("requeued"):
        record.update(action="wait", message="recovery already requeued claims; awaiting runner")
        _save_state({**state, "down_cycles": cycles})
        return record

    bootstrap_complete = state.get("runner_only_tried") and (
        bootstrap_ok is True or state.get("full_bootstrap_tried")
    )
    if bootstrap_complete and not state.get("requeued"):
        released = release_open_claims()
        record.update(
            action="requeue",
            released=released,
            message="back in the queue" if released else "no open claims to release",
        )
        _save_state({**state, "down_cycles": cycles, "requeued": True, "released": released})
        return record

    record.update(action="bootstrap_pending", operator_hint=(
        f"Bootstrap failed; will retry after {int(BOOTSTRAP_RETRY_S)}s or run mesh/bootstrap.sh"))
    _save_state({**state, "down_cycles": cycles})
    return record