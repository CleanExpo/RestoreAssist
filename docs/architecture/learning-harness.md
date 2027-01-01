# Hyper Scale Factory Learning Harness

Status: slice 1 built and run 20/12/2026 on branch `feat/learning-harness-slice-1`,
stacked on the Knowledge Factory (PR #2953). Owner: Phill McGurk.
Code: `lib/knowledge-factory/harness/`, CLI `scripts/learning-harness-run.ts`,
nightly workflow `.github/workflows/learning-harness-nightly.yml`.

## What it does, in one picture

```
 10,000 fictional jobs ──► Knowledge Factory engine ──► JUDGE scores every scope
        ▲                    (served + candidate atoms)      │ completeness · safety-first
        │                                                    │ thresholds · no false scope
        │                                                    ▼
  next round  ◄── promote / reject ◄── calibration (Beta) ◄── outcomes per atom
        │              ▲                                     gap findings ──► proposals (JSON)
        │              └──────── shadow-tested on FRESH jobs ◄──────────────┘
        ▼
  HELD-OUT 5,000 jobs (never trained on) ──► scored against the hidden expert answer ──► learning curve
```

Ten rounds of 10,000 = 100,000 jobs. The loop learns only from judge verdicts.
The curve is measured only against the hidden expert answer on a held-out set
the loop never sees, so a lenient judge cannot pass itself off as improvement.

## Result of the first full run (20/12/2026, reference judge, 5% judge noise)

100,000 jobs judged, 24 seconds on the build sandbox. Files:
`docs/harness-runs/2026-12-20/reference-judge/` (`learning-curve.csv`,
`metrics.json`, `proposals.json`, `learned-atoms.json`, `atom-standings.json`,
`flagged-for-hygienist.json`).

| Round | Jobs judged | Held-out score | Perfect scopes | False scope lines | Learned atoms served |
|------:|------------:|---------------:|---------------:|------------------:|---------------------:|
| 0 (shipped engine) | 0 | **94.72%** | 61.9% | 1.44% | 0 |
| 1 | 10,000 | 94.72% | 61.9% | 1.44% | 0 (14 proposed, shadow-testing) |
| 2 | 20,000 | **97.42%** | **79.5%** | **0.00%** | 14 promoted |
| 3–10 | 30,000–100,000 | 97.42% | 79.5% | 0.00% | 14 (one more candidate never earned promotion) |

```
held-out %  94.7 ▏████████████████████████████████████████████▌        round 0–1
            97.4 ▏███████████████████████████████████████████████▉     round 2–10
```

- **+2.85% relative** on the held-out score; perfect scopes up from 61.9% to 79.5%;
  false scope lines from 1.44% to zero; completeness 89.9% → 96.0%.
- By domain (round 0 → 10): mould 88.4% → 97.2%, biohazard 94.3% → 98.0%,
  water 94.2% → 97.5%, sewage 96.2% → 98.1%; fire, clandestine and
  cross-hazard unchanged (no planted gaps there; nothing got worse).
- **The ten-x ratchet would stop at round 4** (gain under 2% in rounds 3 and 4).
  The full 100,000 was run with `--no-early-stop` because it was asked for;
  rounds 5–10 add nothing. With this judge, 20,000 jobs did all the learning.
- What is left (2.6%) is missing facts, not missing knowledge: with every fact
  recorded, the learned engine scores 99.998% on the same held-out set (the
  shipped engine 97.2%). The engine already asks for the missing fact, which
  earns half credit.

### What it learned (all as data; no source file was edited)

| Learned | Trigger it found blind | Source the expert cited |
|---|---|---|
| NZ sewage disinfection (AU already had it) | `waterCategory = 3` | water damage standard |
| NZ biohazard disinfection | `bloodOrBodyFluids` | trauma standard |
| Category 2 porous removal (AU, NZ) | `waterCategory = 2` and `porousMaterialsAffected` | water damage standard |
| Grey water left standing is re-assessed (AU, NZ) | `waterCategory in 1/2` and `hoursSinceLoss > 48` | water damage standard |
| Condition 2 mould: HEPA vacuum and damp wipe (AU, NZ) | `mouldCondition = 2` | mould standard + founder ruling 20/12/2026 |
| Condition 3 containment when growth is hidden (AU, NZ) | `mouldCondition = 3` and `affectedAreaM2 > 1` | mould standard |
| Narrowed: physical removal only for Condition 3 (AU, NZ) | adds `mouldCondition = 3` | founder ruling 20/12/2026 |
| Narrowed: containment only for Condition 3 (AU, NZ) | adds `mouldCondition = 3` | founder ruling 20/12/2026 |

Flagged for a hygienist: none of the shipped atoms (all stayed "trusted").
Not promoted: `learned.fire-dry-soot-removal.au@1` (it only duplicated a
shipped line; graded on what it adds, it never earned 20 jobs).

## Round 2 (21/12/2026)

Branch `feat/learning-harness-round-2`, stacked on this one. Files:
`docs/harness-runs/2026-12-21/` (README, three runs, `hygienist-review.md`).

- The round-1 findings are now real, sourced atoms (Condition 2 clean, removal and containment on
  the condition model, Category 2 porous removal, grey water left standing). The shipped engine
  starts at **96.57%** held-out (was 94.72%) with zero false scope lines, and the loop needs only
  2 learned atoms (NZ disinfection, a known gap with no NZ register) to reach the same 97.42%.
- **OR-branches.** The learner now builds a trigger from up to two AND-clauses joined by OR
  (`induceDnf`). A second clause is kept only if it adds at least 10 judged-required jobs at 90%
  precision or better, three required for every not-required, and the whole trigger stays at
  90% or better. On the round-1 engine (`--base round1`) it recovers the full containment rule
  blind: Condition 3 and (over 1 m² or HVAC involved). A test proves it on a grid of fact
  combinations; a second test shows scattered judge noise buys no second clause. Both went red
  when the feature or its gates were removed.
- Random judge, 100,000 jobs: flat, 0 promoted, 0 proposals past validation.
- The expert answer key is unchanged (hash of 20,000 answers identical before and after).
  Corrections now match atoms on the unversioned id, so re-versioning an atom cannot silently
  drop one.

## Guards against fooling ourselves

| Guard | Result |
|---|---|
| Held-out set, separate seed, never trained on | Test: training seeds never equal the held-out seed |
| Judge agreement with the expert answer, reported separately | 94.0% for the reference judge at 5% noise |
| **Falsification: random judge, 100,000 jobs** | Held-out stays at 94.72% every round; 0 proposals pass validation; 0 promotions; judge agreement 36.8% exposes the bad judge; all 39 shipped atoms flagged for review (flag only, never changed) |
| Falsification: candidates handed to a random judge | Never promoted (test; red when the calibration gate is removed) |
| Noise cannot buy a learned test | Random labels induce no rule (test; red when the noise gate is removed) |
| Never narrows a stop-work or government-tier atom | Validation rule + test |
| Never learns a test on `yearBuilt` | Regulatory years come only from the registry |
| Credit sharing | A new candidate is graded only on jobs where it adds a line |

Judge quality decides everything. Same run, four rounds each:

| Judge noise | Judge agreement | Held-out after learning | Promoted |
|---:|---:|---:|---:|
| 0% | 100% | 97.42% | 14 |
| 5% | 94% | 97.42% | 14 |
| 15% | 83% | 94.72% (no change) | 0 |
| 30% | 67% | 94.72% (no change) | 0 |

A judge that agrees with experts less than about 90% of the time produces no
learning at all, rather than wrong learning: the promotion bar (lower bound
0.85 after 20 jobs, from `calibration.ts`) cannot be met. That is the safe
failure. It also means **Jev's agreement number is the first thing to read**
after its first night: the synthetic jobs carry expert answers, so Jev's
agreement is measured on every training job.

## The honest limit

The expert answer key (`harness/expert.ts`) is the shipped atoms plus seven
written-down corrections and additions, each citing a registered source. So
this run proves the machinery can find known gaps blind, from verdicts alone,
and cannot be fooled by a random judge. It cannot show gaps nobody has written
down. That is what Jev is for: Jev does not read `expert.ts`, so on the same
jobs it can flag lines the key does not contain. Those show up as proposals
and as disagreement with the key, and need a hygienist to decide who is right.

Other known limits: until round 2 the learner built AND-rules only, so it found
the Condition 3 "area > 1" branch but not the "or HVAC" branch (fixed: OR-branches,
up to two clauses); synthetic data has
correlations real jobs do not (soot only appears with fire), so every learned
atom needs hygienist wording and review before it ships; jobs are fictional.

## Judges

| | ReferenceJudge (`reference-judge`) | JevJudge (`jev`) |
|---|---|---|
| What it is | Deterministic rule oracle written from the atoms' sources, seeded noise | TypeSafe System One decision model, typed answers only |
| Sees | Recorded facts + the scope (never true facts or the key) | Same |
| Asks per job | — | One request: a `noul` question per scope line, per likely-missing line in the active hazard domains, per clearance threshold, plus an overall `score` (about 12 questions, ~1,800 input tokens) |
| Finds | Only gaps written in `expert.ts` | Gaps nobody has written down |
| Cost | Free, 24 s for 100,000 | Billed per token (estimate below) |
| Labelled | Always `reference-judge`, never as Jev | `jev` |

## Switch Jev on

Default route is Phill's own TypeSafe account (ruling 20/12/2026):
`POST https://api.typesafe.ai/v1/systemone`, model `jev-latest`, key
`TYPESAFE_API_KEY`. Optional route: Vercel AI Gateway, model `typesafe-ai/jev`,
key `AI_GATEWAY_API_KEY` (`--route gateway`). Both keys are declared in
`lib/env.ts` and `.env.example`, read only by the CLI, and never printed.
Without a key the CLI prints a notice and exits without a call.

### Run on the Mac Mini

The Jev key already lives on the Mac Mini (Pi-Dev-Ops reads `TYPESAFE_API_KEY`
from the environment for `jev_platform/client.py`). From the RestoreAssist
checkout on this branch, one command:

```
npx tsx scripts/learning-harness-run.ts --judge jev --rounds 10 --per-round 10000
```

Or read the key from 1Password at run time without storing it. Copy
`.env.harness.example` to `.env.harness` (git-ignored), put your own vault and
item reference in place of the placeholder, then:

```
op run --env-file=.env.harness -- npx tsx scripts/learning-harness-run.ts --judge jev --rounds 10 --per-round 10000
```

- Writes `docs/harness-runs/<YYYY-MM-DD>/jev/` (metrics JSON, learning-curve CSV,
  proposals, learned atoms, standings, hygienist list).
- Checkpoints to `.learning-harness/jev/checkpoint.json` (git-ignored) every
  1,000 jobs and resumes from it on the next run. `--fresh` starts again.
- Default cap: 10,000 Jev calls per run, so ten nights = 100,000.
  `--max-judge-calls 100000` lifts the call cap; the dollar limit below still
  applies, so 100,000 calls take about two runs.
- Hard dollar limit: US$5 a run (`--max-usd` can lower it, never raise it). Each
  request reserves the most it can cost (64,000 tokens) before it is sent, then
  is charged what Jev reports. A retry, an error, a timeout or an answer with no
  token count keeps the full reservation. At the limit the run stops, saves its
  checkpoint and the next run carries on.
- Backs off on 429/5xx (honours `Retry-After`, up to 6 retries), 4 calls in
  parallel (`--concurrency`); stops closed, learning nothing from the round,
  if more than 20% of calls fail.

### Nightly on GitHub Actions

`.github/workflows/learning-harness-nightly.yml`: 23:41 Brisbane every night,
plus a manual run with `rounds`, `per_round`, `max_judge_calls`, `fresh`.
Read-only permissions; the key comes from the secret `TYPESAFE_API_KEY` in a
`learning-harness` environment; with no secret it posts a notice and runs
nothing. Before the paid step it counts the workflow's runs in the last 24 hours
and refuses once their limits could add up to US$20 (so at most three runs a
day), and it refuses a re-run. It does not see spend from other tools or from
the Mac Mini command on the same account. The checkpoint passes from night to night as an artifact; metrics are
uploaded as the `learning-harness-metrics` artifact. **It only becomes active
once merged to `main`** (GitHub runs schedules from the default branch).

### Cost estimate (UNVERIFIED until the first real call)

About 1,800 input tokens and 12 typed answers per job (measured from the
request builder over 2,000 jobs; largest 2,700). At TypeSafe's list price of
US$0.042 per million input tokens, output free (docs.typesafe.ai/pricing, read
21/12/2026): about 18 million tokens, roughly US$0.76, per 10,000-job night, and
about US$7.60 for 100,000. Read the real number from `jevUsage` in `metrics.json` after
night one.

## What Jev changes versus the reference judge

1. It can find gaps the key does not contain — the point of the exercise.
2. Its agreement with the key is measured every round; below about 90% the
   loop learns nothing (safe) and the agreement number says why.
3. Proposals Jev drives that the key disagrees with are the most valuable
   output: send those to a hygienist first.
4. Jev never writes prose, so learned atoms carry a generated mechanism line
   marked "Needs hygienist wording before it ships".

## Owner GO items

1. **GO** — merge this stacked PR after #2953 (activates the nightly schedule).
2. **GO** — add `TYPESAFE_API_KEY` to a `learning-harness` GitHub environment,
   or run the Mac Mini command above (key already there).
3. **GO** — hygienist review of `learned-atoms.json` before any learned atom
   is written into `lib/knowledge-factory/atoms/` (the harness never edits source).
4. **GO** — real-job learning (Disaster Recovery Queensland history) on Phill's
   own server, per the 17/12/2026 ruling; the harness takes any judge and any
   job source.

## UNVERIFIED

- Live Jev contract: request and response shapes follow the published System
  One examples (questions keyed by name, `noul` and `score` answers). Neither
  TypeSafe nor the gateway is reachable from the build sandbox; the client is
  tested against a mocked fetch only and fails closed on any other shape. The
  gateway URL path and whether `score` counts levels from 0 are assumptions.
- Token cost: estimated from request size, not billed usage.
- The nightly workflow has not run (it cannot until merged to `main`).
