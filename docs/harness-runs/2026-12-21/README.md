# Learning harness — round 2 runs, 21/12/2026

Engine: Knowledge Factory with the round-2 atoms (branch `feat/learning-harness-round-2`).
Learner: AND rules plus OR-branches (up to two conjunctions). Every run: 10 rounds × 10,000
fictional jobs = 100,000 judged, held-out 5,000 jobs (seed 20261220), `--no-early-stop`.
All three ran on the build sandbox in about 30 seconds each.

| Folder | Judge | Starting engine | Held-out start → end | Learned atoms served |
|---|---|---|---:|---:|
| `reference-judge/` | reference judge, 5% noise (NOT Jev) | shipped round-2 engine (42 atoms) | **96.57% → 97.42%** | 2 |
| `reference-judge-round1-engine/` | reference judge, 5% noise | round-1 engine (`--base round1`) | 94.72% → 97.42% | 14 |
| `random-judge/` | random (falsification control) | shipped round-2 engine | 96.57% → 96.57% (flat) | 0 |

## Round by round (held-out score)

| Round | Jobs judged | Round 1 run (20/12, AND learner) | Round 2 run (21/12, round-2 engine) | Random judge |
|---:|---:|---:|---:|---:|
| 0 | 0 | 94.72% | **96.57%** | 96.57% |
| 1 | 10,000 | 94.72% | 96.57% | 96.57% |
| 2 | 20,000 | 97.42% | **97.42%** | 96.57% |
| 3–10 | 30,000–100,000 | 97.42% | 97.42% | 96.57% |

Perfect scopes: round 1 started at 61.9%, round 2 starts at **70.3%**, both end at 79.5%.
False scope lines: 1.44% at the round-1 start, **0.00%** at the round-2 start.

```
held-out %   round 1 start  94.7 ▏████████████████████████████████████████████▌
             round 2 start  96.6 ▏██████████████████████████████████████████████▍   ← sourced atoms, no learning yet
             both, learned  97.4 ▏███████████████████████████████████████████████▉
```

## What it means

- Writing the round-1 findings into real, sourced atoms moved the shipped engine from 94.72% to
  96.57% before any learning, and removed every false scope line.
- The loop then needed only **2** learned atoms (round 1 needed 14): New Zealand disinfection for
  sewage and for blood and body fluids. They are learned, not shipped, on purpose — see the known
  gap in `docs/architecture/knowledge-factory.md`.
- Same ceiling, 97.42%. What is left is missing facts, not missing knowledge (round 1 showed the
  learned engine scores 99.998% when every fact is recorded).
- OR-learner on the round-1 start: it now learns the full containment rule blind,
  `mouldCondition = 3 and (affectedAreaM2 > 1 or hvacAffected)`; the AND learner on 20/12 found only
  the `> 1 m²` half. Held-out end 97.4231% versus 97.4173% on 20/12: +0.006 points, because hidden
  Condition 3 growth with the HVAC involved and under 1 m² is rare in the generated jobs.
- Random judge: 0 proposals pass validation in any round (72–76 rejected each round), 0 promoted,
  held-out flat to the last decimal, judge agreement 36–37% (the reference judge: 94%). All 42
  shipped atoms are flagged for review in that run (flag only; nothing is changed).
- The expert answer key did not move: a hash of its answers on 20,000 jobs is identical before and
  after the round-2 atom changes (`8840469…47d3`).
