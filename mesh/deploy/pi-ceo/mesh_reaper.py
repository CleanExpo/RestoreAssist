# Deploy artifact: copy to Pi-Dev-Ops app/server/mesh_reaper.py (RA-8406).
# See README.md in this folder.

"""Stale-claim reaping, split out of `routes/mesh.py` (UNI-2301, RA-7405)."""

from __future__ import annotations

import logging
import urllib.parse
from datetime import datetime, timedelta, timezone
from typing import Any, Callable

from . import mesh_fleet, mesh_requeue

log = logging.getLogger("pi-ceo.mesh.reaper")

CANDIDATES = ("mesh_work_claims?select=id,linear_id,machine,claimed_at"
              "&state=in.(claimed,working)&claimed_at=lt.{cutoff}")
LIVENESS = "mesh_fleet?select=host,is_stale,status"


def survey(get: Callable[[str], "tuple[int, str]"], ttl_minutes: int):
    cutoff = (datetime.now(timezone.utc) - timedelta(minutes=ttl_minutes)).isoformat()
    candidates, problem = get_rows(get, CANDIDATES.format(cutoff=urllib.parse.quote(cutoff)))
    if problem:
        return None, f"candidate read failed ({problem})"
    if not candidates:
        return [], {}
    fleet, problem = get_rows(get, LIVENESS)
    if problem:
        return None, (f"liveness read failed ({problem}) — refusing to reap "
                      f"{len(candidates)} claim(s) without knowing who is alive")
    return candidates, {m["host"]: m for m in fleet if "host" in m}


def machine_protects_claims(row: dict | None) -> bool:
    if not row:
        return False
    if row.get("status") == "runner-down":
        return False
    return row.get("is_stale") is False


def get_rows(get, path):
    return mesh_fleet.read(get, path)


OPEN_CLAIMS = "mesh_work_claims?select=id,linear_id,machine&state=in.(claimed,working)"


def release_runner_down(
    get: Callable[[str], "tuple[int, str]"],
    sb: Callable[..., Any],
    mark_reaped: Callable[[str], bool],
    graphql: Callable[[str], dict] | None = None,
) -> list[dict]:
    fleet, problem = get_rows(get, LIVENESS)
    if problem:
        log.warning("reap: runner-down release skipped — %s", problem)
        return []
    down = {m["host"] for m in fleet if m.get("status") == "runner-down" and "host" in m}
    if not down:
        return []
    candidates, problem = get_rows(get, OPEN_CLAIMS)
    if problem:
        log.warning("reap: runner-down claims read failed (%s)", problem)
        return []
    now_iso = datetime.now(timezone.utc).isoformat()
    reaped: list[dict] = []
    for c in candidates:
        if c.get("machine") not in down:
            continue
        if _release(sb, c["id"], now_iso):
            reaped.append({"linear_id": c["linear_id"], "machine": c.get("machine")})
            mark_reaped(c["linear_id"])
            if graphql:
                mesh_requeue._comment(
                    graphql, c["linear_id"], c.get("machine") or "a node", "runner_down")
    return reaped


def reap(get, sb, mark_reaped, ttl_minutes: int) -> list[dict]:
    candidates, liveness = survey(get, ttl_minutes)
    if candidates is None:
        log.warning("reap: skipping sweep — %s", liveness)
        return []
    now_iso = datetime.now(timezone.utc).isoformat()
    reaped: list[dict] = []
    for c in candidates:
        machine = c.get("machine")
        if machine is not None and machine_protects_claims(liveness.get(machine)):
            continue
        if _release(sb, c["id"], now_iso):
            reaped.append({"linear_id": c["linear_id"], "machine": machine})
            mark_reaped(c["linear_id"])
    return reaped


def _release(sb: Callable[..., Any], claim_id: str, now_iso: str) -> bool:
    status, body = sb(
        "PATCH",
        f"mesh_work_claims?id=eq.{claim_id}&state=in.(claimed,working)",
        {"state": "released", "released_at": now_iso},
        prefer="return=representation",
    )
    return status < 300 and bool(mesh_fleet.parse_rows(body)[0])