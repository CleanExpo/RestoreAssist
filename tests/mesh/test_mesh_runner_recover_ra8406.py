"""RA-8406 — local runner recover + server reaper treats runner-down as dead."""
from __future__ import annotations

import json
import sys
from pathlib import Path
from unittest import mock

import pytest

REPO = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(REPO))
sys.path.insert(0, str(REPO / "mesh"))

import runner_recover  # noqa: E402
from app.server import mesh_reaper  # noqa: E402


NOW = 1_900_000_000.0


def test_runner_down_needs_two_cycles_before_bootstrap(tmp_path, monkeypatch):
    state = tmp_path / "recover.json"
    crumb = tmp_path / "crumb.json"
    crumb.write_text(json.dumps({"state": "idle", "ts": NOW - 1200}))
    monkeypatch.setattr(runner_recover, "RECOVER_STATE", state)
    monkeypatch.setattr(runner_recover, "MESH_RUNNER_STATE", str(crumb))
    monkeypatch.setattr(runner_recover, "run_bootstrap", lambda: (True, "ok"))

    path = str(crumb)
    assert runner_recover.maybe_recover([], now=lambda: NOW, state_path=path)["down_cycles"] == 1
    assert runner_recover.maybe_recover([], now=lambda: NOW, state_path=path)["action"] == "bootstrap"


def test_bootstrap_runs_once_then_requeues(tmp_path, monkeypatch):
    state = tmp_path / "recover.json"
    crumb = tmp_path / "crumb.json"
    crumb.write_text(json.dumps({"state": "idle", "ts": NOW - 1200}))
    monkeypatch.setattr(runner_recover, "RECOVER_STATE", state)
    monkeypatch.setattr(runner_recover, "MESH_RUNNER_STATE", str(crumb))
    monkeypatch.setattr(runner_recover, "run_bootstrap", lambda: (True, "ok"))
    released = ["RA-8406"]

    monkeypatch.setattr(runner_recover, "release_open_claims", lambda: released)
    path = str(crumb)
    runner_recover.maybe_recover([], now=lambda: NOW, state_path=path)  # cycle 1
    runner_recover.maybe_recover([], now=lambda: NOW, state_path=path)  # bootstrap
    rec = runner_recover.maybe_recover([], now=lambda: NOW, state_path=path)  # requeue
    assert rec["action"] == "requeue"
    assert rec["released"] == released


def test_machine_protects_claims_false_when_runner_down():
    assert mesh_reaper.machine_protects_claims({"is_stale": False, "status": "runner-down"}) is False
    assert mesh_reaper.machine_protects_claims({"is_stale": False, "status": "online"}) is True
    assert mesh_reaper.machine_protects_claims({"is_stale": True, "status": "online"}) is False


def test_release_runner_down_frees_claims():
    fleet = [{"host": "Phills-MacBook-Pro", "is_stale": False, "status": "runner-down"}]
    claims = [
        {"id": "c1", "linear_id": "RA-8406", "machine": "Phills-MacBook-Pro", "state": "claimed"},
        {"id": "c2", "linear_id": "RA-1", "machine": "Phills-Mac-mini", "state": "claimed"},
    ]
    calls: list[str] = []

    def get(path: str):
        if "mesh_fleet" in path:
            return 200, json.dumps(fleet)
        return 200, json.dumps(claims)

    def sb(method, path, body=None, prefer=None):
        calls.append(path)
        return 200, json.dumps([{"id": "c1", "linear_id": "RA-8406", "machine": "Phills-MacBook-Pro"}])

    marked: list[str] = []
    commented: list[tuple[str, str]] = []

    with mock.patch.object(mesh_reaper.mesh_requeue, "_comment",
                           side_effect=lambda g, lid, m, code: commented.append((lid, code))):
        out = mesh_reaper.release_runner_down(
            get, sb, lambda lid: marked.append(lid) or True, lambda q: {})
    assert len(calls) == 1
    assert out == [{"linear_id": "RA-8406", "machine": "Phills-MacBook-Pro"}]
    assert marked == ["RA-8406"]
    assert commented == [("RA-8406", "runner_down")]