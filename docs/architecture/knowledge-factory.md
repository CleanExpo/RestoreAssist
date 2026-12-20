# Knowledge Factory — RestoreAssist's own restoration IP

Status: slice 1 shipped in code (`lib/knowledge-factory/`), not yet wired into
the scope UI. Owner: Phill McGurk. Started 20/12/2026.

## The idea in one line

Turn every restoration decision into a **Knowledge Atom** that a machine can
apply, a hygienist can audit and a finished job can grade — then let
RestoreAssist's own job outcomes sharpen the atoms over time. Competitors can
copy a checklist; they cannot copy a calibrated, outcome-graded decision base
built from thousands of ANZ jobs.

## The atom (the unit of IP)

```
WHEN    site facts match           trigger      (machine-checkable)
DO      this scope line            action       (price-list itemType)
BECAUSE this mechanism             mechanism    (hygienist "why", our words)
PROVE   with this clearance test   verification (method + pass criterion)
PER     these sources              provenance   (government / standard / journal / practice / field)
SCORED  by field outcomes          calibration  (Beta belief per atom)
```

Atoms are jurisdiction-scoped (AU / NZ), versioned (`id@n`) and never quote
standard text — they cite (`standardCite()`) and explain in our own words.

## The factory (six stations)

| # | Station | What it does | Status |
|---|---------|--------------|--------|
| 1 | Mine | Pull candidate knowledge from AU/NZ government guidance, standards (cite only), journals, and RestoreAssist's own completed jobs | Manual for slice 1 (sources in `sources.ts`, checked live 20/12/2026) |
| 2 | Extract | Turn a source into proposed atoms (AI drafts, schema-checked) | Next |
| 3 | Verify | Adversarial checker + citation check + copyright guard before an atom is accepted | Tests in place; AI checker next |
| 4 | Serve | `runKnowledgeFactory(facts, jurisdiction)` → stop-work items, scope lines with reasons and citations, clearance plan, ranked questions | **Shipped** |
| 5 | Learn | Every finished job grades the atoms that fired; Beta belief per atom; field-learned candidates promoted only past 20 jobs and 0.85 lower bound; failing atoms flagged for a hygienist | **Shipped** (`calibration.ts`); needs outcome capture |
| 6 | Ratchet | Scorecard metric; each round must beat the last | **Shipped** (`scorecard.ts`) |

## Ratchet record

Metric: **full-chain atoms** (trigger + mechanism + source + clearance test).

| Round | What changed | Atoms | Full-chain | Kept |
|-------|--------------|-------|------------|------|
| Baseline | Legacy scope modules: 68 fixed lines (fire 28, biohazard 21, storm 11, mould 8), no structured mechanism or clearance test; clandestine has no scope engine | 0 | 0 | — |
| 1 | 37 atoms across 7 domains, engine, calibration | 37 | 7 | yes |
| 2 | Clearance tests added to 27 atoms; questions split into follow-up vs screening | 37 | 34 | yes |
| 3 (21/12/2026) | Learning-harness findings written as sourced atoms: Condition 2 clean, removal and containment on the condition model, Category 2 porous, grey water deteriorates | 42 | 39 | yes |

(Asbestos and lead presumption atoms became one per jurisdiction between rounds 2 and 3, so the
round-1 engine counts 39 atoms, 36 full-chain.)

### Learning-harness ratchet (held-out score against the hidden expert answer)

Reference judge at 5% noise (not Jev), 5,000 held-out jobs, seed 20261220. Files in
`docs/harness-runs/2026-12-20/` and `docs/harness-runs/2026-12-21/`.

| Stage | Engine | Held-out | Perfect scopes | False lines | Learned atoms needed |
|---|---|---:|---:|---:|---:|
| Baseline | shipped 20/12/2026 | 94.72% | 61.9% | 1.44% | — |
| Round 1 (20/12) | baseline + 14 learned (AND learner) | 97.42% | 79.5% | 0.00% | 14 |
| Round 2 start (21/12) | round-2 sourced atoms, nothing learned | **96.57%** | 70.3% | **0.00%** | 0 |
| Round 2 end (21/12) | round-2 atoms + 2 learned (NZ disinfection) | 97.42% | 79.5% | 0.00% | 2 |
| Control | random judge, 100,000 jobs | flat at 96.57% | | | 0 promoted |

The ceiling (97.42%) is missing facts, not missing knowledge. The next gain comes from capturing
the facts, mould condition first, not from more rules.

### Known gap: New Zealand disinfectant claims (21/12/2026)

The AU sewage and biohazard disinfection atoms rely on ARTG listing of the specific claim (TGA).
No New Zealand equivalent was found on a NZ government source. The Commerce Commission requires
germ-kill claims to be substantiated (Fair Trading Act 1986 s 12A; Zoono, 2023), MPI approves
sanitisers for food premises only, the EPA approves hazardous substances under HSNO without saying
anything about efficacy, and Medsafe's categorisation pages do not cover surface disinfectants. No
NZ registration route could be verified, so no NZ disinfection atom ships; the harness learns a
generic "clean, then disinfect" line for NZ (field-outcome tier, flagged for hygienist wording).
Question for the hygienist: record the product's substantiation for its claim in place of an ARTG
number? See `docs/harness-runs/2026-12-21/hygienist-review.md`.

10x target: 340 full-chain atoms, the majority field-calibrated.

## What the engine already does that the legacy modules do not

- **Clandestine labs**: a full scope with AU (0.5 / 10 µg/100 cm²) and NZ
  (NZS 8510 1.5; rental use-only 15) validation levels chosen by jurisdiction,
  property use and activity. Unknown activity is treated as manufacture.
- **Stop-work gates**: pre-1990 asbestos (AU), wet electrics, sagging
  ceilings, unfixed mould source, suspected lab.
- **Questions that matter**: only facts that change scope are asked,
  in-context follow-ups first, then a short screening checklist — this is
  Margot's room-by-room question bank.
- **Hazard agents**: each job lists the agents in play (e.g. benzo[a]pyrene,
  enteric viruses, methamphetamine, lead) — the seed of a hazard graph.

## Findings raised while building — status after founder review 20/12/2026

1. **Mould by area → by condition: DONE.** `generateMouldScopeByCondition()`
   in `lib/scope-mould.ts`: Condition 1 no scope, Condition 2 HEPA vacuum and
   damp wipe (nothing removed, whatever the area), Condition 3 physical
   removal with extent sizing containment. `scope-dispatcher` prefers
   `mouldCondition`; the area class is kept only as a deprecated fallback.
   No production caller passed `contaminationClass`, so no live estimate moved.
   Still to do: capture the condition in the inspection flow; replace the US
   "EPA-registered antimicrobial" wording in the legacy lines. Round 2
   (21/12/2026): the Knowledge Factory mould atoms now use the same model
   (`mould.condition2-hepa-damp-wipe@1`, `mould.physical-removal@2`,
   `mould.containment-negative-air@2`: Condition 3 over 1 m² or HVAC involved).
2. **S500 edition: CORRECTED FINDING.** `STANDARDS_VERSIONS.S500 = 2021` is
   right: it is the ANSI original. The AU governing document is modelled by
   `AS_IICRC_ADOPTIONS` / `applicableStandard()` (AS-IICRC S500:2025). Knowledge
   Factory citations now resolve per jurisdiction (AU → AS-IICRC, NZ → ANSI).
   Remaining: about 1,000 hand-typed "S500:2021" lines in 232 files should move
   to `applicableStandard()` — a staged migration, internal lines only while
   RA-8844 governs customer surfaces.
3. **NZ asbestos and lead: DONE.** Presumption years come from the regulatory
   registry (AU asbestos 2004, NZ 2000; AU lead 1970, NZ 1980), replacing the
   1990 householder rule of thumb.

## Google Drive standards library

The product already ingests standards from Drive (`GOOGLE_DRIVE_STANDARDS_FOLDER_ID`,
service account, `lib/rag/run-standards-ingest.ts` → `IicrcChunk`, 40,717 chunks
in July 2026). Next slice: each atom's standard citation retrieves its
supporting passage from `IicrcChunk` for internal hygienist review — never
shown to customers (copyright guard and RA-8844).

## Next steps (owner-gated items marked GO)

1. Wire `runKnowledgeFactory` into scope building beside `scope-dispatcher`
   (feature-flagged, read-only).
2. **GO** — Prisma models `KnowledgeAtomRecord` (versioned atoms) and
   `AtomOutcome` (job → atom → passed), plus outcome capture at job close.
   Database change, so it needs Phill's GO.
3. **GO** — Run the Disaster Recovery Queensland historical jobs through
   the factory on Phill's own server, personal details stripped, to mint the
   first field-learned atoms (per the 17/12/2026 ruling that training data
   never leaves his server).
4. Extraction station: AI drafts atoms from new government guidance;
   adversarial checker; human hygienist approves.
5. Clandestine Remediation add-on: package the clandestine atoms as a paid
   add-on with an assessment-to-validation report.
