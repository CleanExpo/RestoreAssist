"""RA-8406 — full path incl. server reaper (requires Pi-Dev-Ops app on PYTHONPATH)."""
from __future__ import annotations

import json
import sys
from pathlib import Path
from unittest import mock

import pytest

REPO = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(REPO))
sys.path.insert(0, str(REPO / "mesh"))

import runner_recover  # noqa: E402

pytest.importorskip("app")

from app.server import mesh_reaper  # noqa: E402

NOW = 1_900_000_000.0


def test_end_to_end_recovery_pipeline(tmp_path, monkeypatch):
    state = tmp_path / "recover.json"
    crumb = tmp_path / "crumb.json"
    crumb.write_text(json.dumps({"state": "idle", "ts": NOW - 1200}))
    monkeypatch.setattr(runner_recover, "RECOVER_STATE", state)
    monkeypatch.setattr(runner_recover, "kickstart_runner", lambda: (True, "kick"))
    monkeypatch.setattr(runner_recover, "run_bootstrap", lambda runner_only=False: (True, "ok"))
    released = ["RA-8406"]
    monkeypatch.setattr(runner_recover, "release_open_claims", lambda: released)
    path = str(crumb)

    runner_recover.maybe_recover([], now=lambda: NOW, state_path=path)
    runner_recover.maybe_recover([], now=lambda: NOW, state_path=path)
    runner_recover.maybe_recover([], now=lambda: NOW, state_path=path)
    rec = runner_recover.maybe_recover([], now=lambda: NOW, state_path=path)
    assert rec["action"] == "requeue"
    assert rec["released"] == released


def test_machine_protects_claims_false_when_runner_down():
    assert mesh_reaper.machine_protects_claims({"is_stale": False, "status": "runner-down"}) is False
    assert mesh_reaper.machine_protects_claims({"is_stale": False, "status": "online"}) is True


def test_release_runner_down_frees_claims():
    fleet = [{"host": "Phills-MacBook-Pro", "is_stale": False, "status": "runner-down"}]
    claims = [
        {"id": "c1", "linear_id": "RA-8406", "machine": "Phills-MacBook-Pro", "state": "claimed"},
    ]

    def get(path: str):
        if "mesh_fleet" in path:
            return 200, json.dumps(fleet)
        return 200, json.dumps(claims)

    def sb(method, path, body=None, prefer=None):
        return 200, json.dumps([{"id": "c1", "linear_id": "RA-8406", "machine": "Phills-MacBook-Pro"}])

    marked: list[str] = []
    with mock.patch.object(mesh_reaper.mesh_requeue, "_comment",
                           side_effect=lambda *a: marked.append(a[1])):
        out = mesh_reaper.release_runner_down(get, sb, lambda lid: marked.append(lid) or True,
                                              lambda q: {})
    assert out[0]["linear_id"] == "RA-8406"