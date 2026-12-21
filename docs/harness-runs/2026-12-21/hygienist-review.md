# Hygienist review — round 2 atoms (21/12/2026)

For: Phill McGurk. One line each: what the engine now says, why, the source, and a box.
Every source link was opened and read on 21/12/2026. IICRC standards are cited, never quoted, and
were not fetched (paid documents); the edition is chosen per job by `applicableStandard()`.

| # | Atom | What it now says | Why | Sources | Accept / reject |
|---|---|---|---|---|---|
| 1 | `mould.condition2-hepa-damp-wipe@1` **new** | Condition 2 (settled spores, no growth): HEPA vacuum and damp-wipe the surfaces. Nothing is removed. | The material is sound; the spores sit on top as dust. HEPA plus damp wipe lifts them without stirring them up. | Mould standard; WorkSafe NZ (HEPA vacuum, then wipe); WA Health 2024 (damp cloth or HEPA vacuum, no dry brushing) | [ ] Accept [ ] Reject |
| 2 | `mould.physical-removal@2` **changed** (was @1: any visible mould) | Physical removal only for Condition 3 (actual growth). | Growth roots into porous linings, and dead mould still causes reactions, so it has to come out. Condition 2 is cleaned instead. | Mould standard; WA Health 2024 (porous material that cannot be cleaned is discarded); ESR for the NZ Ministry of Health 2019 | [ ] Accept [ ] Reject |
| 3 | `mould.containment-negative-air@2` **changed** (was @1: visible mould over 1 m² or HVAC) | Containment under negative air for Condition 3 **over 1 m² OR with the HVAC involved**. It now also fires on hidden growth. | Cutting out growth releases lots of spores. Over about 1 m² they spread, and a ducted system carries them to every room it serves, so either reason is enough on its own. | Mould standard; WA Health 2024 (over about 1 m², or HVAC involved, is "complex": isolate it and hold it under negative pressure); WorkSafe Queensland (seal or shut down the HVAC; negative pressure enclosure); ESR 2019 (NZ) | [ ] Accept [ ] Reject |
| 4 | `water.cat2-porous-removal@1` **new** | Category 2: wet underlay is removed. Carpet and other porous items are assessed, then cleaned or removed. | Underlay is a thick sponge that cannot be cleaned all the way through. Carpet fibres can be reached by hot-water extraction. | Water damage standard; NC State Extension 2024 (padding soaked by grey water is removed, no exceptions; grey-water carpet may be professionally cleaned). This is overseas guidance, used as supporting evidence only. | [ ] Accept [ ] Reject |
| 5 | `water.grey-water-deteriorates@1` **new** | Category 2 water left standing for more than 48 hours is treated as Category 3 unless the evidence says otherwise. | Bacteria multiply on the organic load in warm cavities, so after about two days the risk is closer to black water. | Water damage standard only. **No public source was fetched for the 48-hour figure.** Please confirm it or give a better one. | [ ] Accept [ ] Reject |
| 6 | NZ disinfection, sewage and blood (`learned.sewage-disinfection.nz@1`, `learned.bio-disinfection.nz@1`) **learned, not shipped** | New Zealand jobs get a "clean, then disinfect" line. | The Australian atoms rely on ARTG listing, and that does not exist in New Zealand (see below). | Water damage standard; trauma standard | [ ] Write as shipped atoms [ ] Leave learned |

## The New Zealand gap, in plain words

No New Zealand government source found on 21/12/2026 runs a register for disinfectant kill claims
the way Australia's ARTG does. What was found and read that day:

- **Commerce Commission**: any germ-kill claim must be backed by evidence when it is made (Fair
  Trading Act 1986, s 12A; the 2023 Zoono case). That is a rule about evidence, not a register.
- **MPI**: approves "maintenance compounds" (sanitisers included) for food premises under the
  Animal Products regime. It is about food safety and residues, not efficacy, and it does not cover
  houses.
- **EPA**: approves hazardous substances under the HSNO Act, by group standard or individually. Its
  rules page says nothing about checking whether a product works.
- **Medsafe**: its product-categorisation page and its overview of therapeutic products do not
  mention surface disinfectants.

So the NZ disinfection atom was **left out** rather than invented. The NZ line the engine learns
says "clean, then disinfect" and names no register. Question for the hygienist: should the NZ
report record the product's evidence for its claim (the Fair Trading Act standard) in place of an
ARTG number?

Reviewer: ____________________ Date: ____________
