"""Node-side recovery tests (no Pi-CEO server imports)."""
from __future__ import annotations

import json
import sys
from pathlib import Path

import pytest

REPO = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(REPO / "mesh"))

import runner_recover  # noqa: E402

NOW = 1_900_000_000.0


def _stale_crumb(path: Path) -> None:
    path.write_text(json.dumps({"state": "idle", "ts": NOW - 1200}))


def test_recovery_resets_when_runner_polls_again(tmp_path, monkeypatch):
    state = tmp_path / "recover.json"
    crumb = tmp_path / "crumb.json"
    _stale_crumb(crumb)
    monkeypatch.setattr(runner_recover, "RECOVER_STATE", state)
    monkeypatch.setattr(runner_recover, "kickstart_runner", lambda: (True, "ok"))
    path = str(crumb)

    runner_recover.maybe_recover([], now=lambda: NOW, state_path=path)

    crumb.write_text(json.dumps({"state": "idle", "ts": NOW}))
    rec = runner_recover.maybe_recover([], now=lambda: NOW + 1, state_path=path)
    assert rec and rec["action"] == "recovered"
    saved = json.loads(state.read_text())
    assert saved.get("down_cycles") == 0


def test_two_cycles_then_kickstart_before_bootstrap(tmp_path, monkeypatch):
    state = tmp_path / "recover.json"
    crumb = tmp_path / "crumb.json"
    _stale_crumb(crumb)
    monkeypatch.setattr(runner_recover, "RECOVER_STATE", state)
    kicked = []
    monkeypatch.setattr(runner_recover, "kickstart_runner",
                        lambda: kicked.append(1) or (True, "kick"))
    path = str(crumb)

    assert runner_recover.maybe_recover([], now=lambda: NOW, state_path=path)["action"] == "watch"
    rec = runner_recover.maybe_recover([], now=lambda: NOW, state_path=path)
    assert rec["action"] == "kickstart"
    assert kicked == [1]


def test_bootstrap_failure_allows_retry_not_immediate_requeue(tmp_path, monkeypatch):
    state = tmp_path / "recover.json"
    crumb = tmp_path / "crumb.json"
    _stale_crumb(crumb)
    monkeypatch.setattr(runner_recover, "RECOVER_STATE", state)
    monkeypatch.setattr(runner_recover, "kickstart_runner", lambda: (True, "kick"))
    monkeypatch.setattr(runner_recover, "run_bootstrap", lambda runner_only=False: (False, "fail"))
    monkeypatch.setattr(runner_recover, "release_open_claims", lambda: pytest.fail("should not requeue yet"))
    path = str(crumb)

    runner_recover.maybe_recover([], now=lambda: NOW, state_path=path)
    runner_recover.maybe_recover([], now=lambda: NOW, state_path=path)
    rec = runner_recover.maybe_recover([], now=lambda: NOW, state_path=path)
    assert rec["action"] == "bootstrap_runner_only"
    assert rec["bootstrap_ok"] is False


def test_host_match_is_case_insensitive():
    assert runner_recover._host_matches("Phills-MacBook-Pro") is (
        "phills-macbook-pro".casefold() == runner_recover.HOST.casefold()
    )


def test_release_uses_claims_endpoint(monkeypatch):
    calls = []
    monkeypatch.setattr(
        runner_recover,
        "_api",
        lambda method, path, body=None: calls.append((method, path)) or {
            "claims": [{"machine": runner_recover.HOST, "state": "claimed",
                        "linear_id": "RA-1", "id": "cid"}],
        },
    )
    monkeypatch.setattr(runner_recover, "_host_matches", lambda m: True)
    released = runner_recover.release_open_claims()
    assert released == ["RA-1"]
    assert calls[0][0] == "GET"
    assert "/api/mesh/claims?" in calls[0][1]