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

## Findings raised while building (not changed in this PR)

1. `lib/scope-mould.ts` classifies by affected area (classes 1–4). The mould
   standard's own framework is condition-based (normal ecology → settled
   spores → actual growth). Worth a ruling before customer copy relies on it.
2. `STANDARDS_VERSIONS.S500` is still 2021 while the founder ruling of
   14/12/2026 sets AS-IICRC S500:2025 for internal lines. Atoms cite through
   `standardCite()`, so they follow automatically when that owner changes.
3. No NZ asbestos or lead rule yet — the AU year cut-offs are sourced; NZ
   equivalents need their own sources before an atom is written.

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
