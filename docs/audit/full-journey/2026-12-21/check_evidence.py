#!/usr/bin/env python3
"""Checks that coverage-matrix.json says only what the two lanes' own Playwright reports say.

signoff_gate.py takes a lane's written PASS at its word (UNI-4157). This reads the reports instead.
Usage: check_evidence.py [folder]   Exit 0 = the matrix matches the evidence. Exit 1 = it does not.
"""
import json
import re
import sys
from pathlib import Path

DEVICES = ("desktop", "tablet", "mobile")


def report_targets(path):
    """{device: site address} the run was pointed at, as Playwright recorded it."""
    ran = json.loads(path.read_text())["config"].get("filteredProjects", [])
    return {p["name"]: (p.get("use", {}).get("baseURL") or "").rstrip("/") for p in ran}


def report_results(path):
    """{(row id, device): "PASS" | "FAIL"} from a Playwright JSON report. A row fails if any of its tests fail."""
    out = {}

    def walk(suite):
        for child in suite.get("suites", []):
            walk(child)
        for spec in suite.get("specs", []):
            m = re.match(r"(CONTROL|J\d+[a-z]?)\b", spec["title"])
            if not m:
                continue
            for t in spec["tests"]:
                passed = bool(t["results"]) and all(r["status"] == "passed" for r in t["results"])
                key = (m.group(1), t["projectName"])
                out[key] = "PASS" if passed and out.get(key, "PASS") == "PASS" else "FAIL"

    walk(json.loads(path.read_text()))
    return out


def check(base):
    fails = []
    m = json.loads((base / "coverage-matrix.json").read_text())
    sha = m["production"]["sha"]
    if not re.fullmatch(r"[0-9a-f]{40}", sha):
        fails.append("production sha is not a full commit")
    url = m["production"]["url"].rstrip("/")
    lanes = {}
    for lane, info in m["lanes"].items():
        if info["status"] != "run":
            continue
        if info["sha"] != sha:
            fails.append(f"{lane} tested {info['sha']}, not production {sha}")
        lanes[lane] = report_results(base / info["report"])
        if not lanes[lane]:
            fails.append(f"{lane} report holds no journey tests")
        targets = report_targets(base / info["report"])
        for d in DEVICES:
            if targets.get(d) != url:
                fails.append(f"{lane} {d}: the report's target is {targets.get(d) or 'not recorded'}, not {url}")
    if any(lanes.get("lane-a", {}).get(("CONTROL", d)) != "PASS" for d in DEVICES):
        fails.append("lane-a write-block control did not pass on every device")

    rows = {}
    for row in m["checks"]:
        for lane, claim in row["lanes"].items():
            rows.setdefault(row["journey"], []).append(claim["result"])
            if lane not in lanes:
                if claim["result"] != "NOT RUN":
                    fails.append(f"{row['id']}: {lane} did not run but claims {claim['result']}")
                continue
            for d in DEVICES:
                seen = lanes[lane].get((row["id"], d), "NOT RUN")
                if claim["devices"].get(d) != seen:
                    fails.append(f"{row['id']} {d}: matrix says {claim['devices'].get(d)}, {lane} report says {seen}")
            whole = [claim["devices"].get(d) for d in DEVICES]
            want = "FAIL" if "FAIL" in whole else "NOT RUN" if "NOT RUN" in whole else "PASS"
            if claim["result"] != want:
                fails.append(f"{row['id']}: {lane} result {claim['result']} but its devices give {want}")
            if not claim["evidence"]:
                fails.append(f"{row['id']}: {lane} lists no evidence")
            for e in claim["evidence"]:
                f = base / e
                if not f.is_file() or f.stat().st_size == 0:
                    fails.append(f"{row['id']}: evidence missing or empty: {e}")

    # The other direction: a check the report holds must not be left out of the matrix.
    for lane, seen in lanes.items():
        claimed = {row["id"] for row in m["checks"] if lane in row["lanes"]}
        for missing in sorted({row_id for row_id, _ in seen} - claimed - {"CONTROL"}):
            fails.append(f"{missing}: in the {lane} report but not in the matrix")

    for j in m["journeys"]:
        for who, v in j["verdicts"].items():
            if v["result"] != "NOT RUN":
                if v["sha"] != sha:
                    fails.append(f"{j['id']}: {who} verdict is for {v['sha']}, not production {sha}")
                if not v["evidence"]:
                    fails.append(f"{j['id']}: {who} verdict lists no evidence")
                for e in v["evidence"]:
                    f = base / e
                    if not f.is_file() or f.stat().st_size == 0:
                        fails.append(f"{j['id']}: {who} verdict evidence missing or empty: {e}")
            if v["result"] == "PASS" and (j["not_tested"] or set(rows.get(j["id"], ["none"])) != {"PASS"}):
                fails.append(f"{j['id']}: {who} says PASS but part of the journey failed or was not tested")
    return fails, len(m["checks"])


if __name__ == "__main__":
    base = Path(sys.argv[1]) if len(sys.argv) > 1 else Path(__file__).resolve().parent
    problems, count = check(base)
    for p in problems:
        print("FAIL", p)
    print(f"{count} rows checked, {len(problems)} problems")
    sys.exit(1 if problems or not count else 0)
