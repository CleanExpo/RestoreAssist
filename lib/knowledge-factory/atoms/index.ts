import type { KnowledgeAtom } from "../types";
import { CLANDESTINE_ATOMS } from "./clandestine";
import { BIOHAZARD_ATOMS, CROSS_HAZARD_ATOMS, FIRE_ATOMS, MOULD_ATOMS } from "./mould-bio-fire";
import { SEWAGE_ATOMS, WATER_ATOMS } from "./water-sewage";

export const ALL_ATOMS: readonly KnowledgeAtom[] = [
  ...CROSS_HAZARD_ATOMS,
  ...WATER_ATOMS,
  ...SEWAGE_ATOMS,
  ...BIOHAZARD_ATOMS,
  ...MOULD_ATOMS,
  ...FIRE_ATOMS,
  ...CLANDESTINE_ATOMS,
];
