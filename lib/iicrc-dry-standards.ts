/**
 * Moisture drying goals (RA-8508).
 *
 * The drying goal for a material is the job's reference reading: a reading
 * taken from unaffected like material in the same building (a MoistureReading
 * with `isBaseline`). When no reference reading exists, the fixed values below
 * are used as a starting guide only.
 *
 * The guide values have no cited source. They are not a published standard and
 * must never be labelled as one (no standard name beside them in the UI,
 * reports, emails or AI prompts). The path of this file is historical.
 *
 * Guide status bands (MC%):
 *   dry    = reading <= dryThreshold
 *   drying = dryThreshold < reading <= wetThreshold
 *   wet    = reading > wetThreshold
 */

import {
  isMoistureContentUnit,
  meterScale,
  moistureText,
  type MeterScale,
} from "@/lib/moisture/units";

export interface DryStandard {
  material: string;
  label: string;
  dryThreshold: number; // <= this = DRY
  wetThreshold: number; // > this = WET (between = DRYING)
  unit: string; // "%" for all in this simplified model
  notes?: string;
}

/** Shown wherever a guide value is displayed in place of a reference reading. */
export const MOISTURE_GUIDE_LABEL = "Starting guide only, not a standard";

/** What the contractor should do instead of relying on the guide. */
export const MOISTURE_GUIDE_HINT =
  "Replace it with a reference reading taken from unaffected like material in the same building.";

/** How a reference-based goal is described. */
export const REFERENCE_READING_LABEL =
  "Reference reading from unaffected like material in the same building";

export const MOISTURE_GUIDE_VALUES: DryStandard[] = [
  {
    material: "timber",
    label: "Timber / Hardwood",
    dryThreshold: 19,
    wetThreshold: 25,
    unit: "%",
  },
  {
    material: "softwood",
    label: "Softwood / Pine",
    dryThreshold: 19,
    wetThreshold: 25,
    unit: "%",
    notes: "Same as hardwood — varies by species",
  },
  {
    material: "plasterboard",
    label: "Plasterboard / Drywall",
    dryThreshold: 1.5,
    wetThreshold: 5,
    unit: "%",
  },
  {
    material: "concrete",
    label: "Concrete / Masonry",
    dryThreshold: 3.5,
    wetThreshold: 8,
    unit: "%",
  },
  {
    material: "carpet",
    label: "Carpet",
    dryThreshold: 3,
    wetThreshold: 10,
    unit: "%",
  },
  {
    material: "vinyl",
    label: "Vinyl / LVT",
    dryThreshold: 3.5,
    wetThreshold: 8,
    unit: "%",
  },
  {
    material: "particleboard",
    label: "Particleboard / MDF",
    dryThreshold: 10,
    wetThreshold: 18,
    unit: "%",
  },
  {
    material: "brick",
    label: "Brick / Render",
    dryThreshold: 4,
    wetThreshold: 10,
    unit: "%",
  },
  {
    material: "insulation",
    label: "Insulation (fibreglass)",
    dryThreshold: 2,
    wetThreshold: 8,
    unit: "%",
  },
  {
    material: "other",
    label: "Other / Unknown",
    dryThreshold: 15,
    wetThreshold: 25,
    unit: "%",
  },
];

export const METER_TYPES = [
  { value: "pin", label: "Pin Meter (invasive)" },
  { value: "non_invasive", label: "Non-Invasive / Pinless" },
  { value: "hygrometer", label: "Thermo-Hygrometer (RH%)" },
  { value: "infrared", label: "Infrared Thermometer" },
];

/** Lower case, with every dash, bracket, slash and extra space made one space. */
const words = (text: string | null | undefined) =>
  (text ?? "")
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .trim();

/**
 * The guide row a free-text surface type belongs to, by the words in it: the
 * job form lets people type "Drywall" or "timber floor". Every reader finds its
 * guide value through here, so a chart and a sign-off can't disagree.
 */
const GUIDE_WORDS: ReadonlyArray<readonly [material: string, words: RegExp]> = [
  ["softwood", /softwood|\bpine\b|weather ?boards?/],
  ["particleboard", /particle ?board|\bmdf\b|chip ?board|^sub ?floor(ing)?$/],
  ["plasterboard", /plaster|dry ?wall|sheet ?rock|gypsum|gyprock|\bgib(board)?\b/],
  ["timber", /timber|(?<!soft)wood|floor ?boards?/],
  ["concrete", /concrete|masonry|slab/],
  ["carpet", /carpet/],
  ["vinyl", /vinyl|lvt|lvp|\blino(leum)?\b/],
  ["insulation", /insulation|batts|fibreglass/],
  ["brick", /brick|render/],
];

/** The guide's catch-all row, picked by name: "Other" or "Other / Unknown". */
const CHOSEN_OTHER = /^other( unknown)?$/;

/**
 * Words that say one material is made to look like another. The guide row for
 * the material it copies is not its own: "wood-look tile" is not timber.
 */
const FINISH =
  /\b(look|like|effect|style|grain|woodgrain|print|pattern|faux|imitation|finish|veneer|wrap|laminate)\b/;
const COPIED = new Set(["timber", "softwood", "concrete", "brick", "plasterboard"]);
/** The word just before the finish is what is copied: "carpet-look tile". */
const COPIED_WORD = /\b\p{L}+(?= (look|like|effect|style|grain|print|pattern|finish|wrap)\b)/gu;

/** Materials the guide has no value for, whatever else the name mentions. */
const NOT_IN_GUIDE = /\b(ceramic|porcelain|terrazzo|marble|granite|stone|slate)\b/;

/**
 * The guide's timber values are by far its loosest, so they are only for a name
 * made wholly of these words. Anything else needs a reference reading.
 */
const TIMBER_WORDS =
  /\b(timbers?|(hard|soft)?wood(en)?|pine|ply ?wood|ply|oak|ash|spotted gum|blackbutt|jarrah|merbau|weather ?boards?|solid|engineered|floating|structural|floor ?boards?|floors?|flooring|sub ?floors?|boards?|walls?|ceilings?|skirtings?|frames?|framing|studs?|joists?|bearers?|beams?|posts?|plates?|battens?|noggins?|trims?|lining|linings|architraves?|planks?|doors?|windows?|jambs?|sills?|stairs?|treads?|cabinets?|cabinetry|bench(top)?|decks?|decking|cladding|deep|surface|top|bottom|lower|upper|left|right|north|south|east|west|internal|external|interior|exterior|\d+|[a-z])\b/g;

const guideRowsNamed = (text: string) => {
  if (NOT_IN_GUIDE.test(text)) return [];
  // Brick veneer is a real wall of bricks.
  const finish = FINISH.test(text.replace(/\bbrick veneer\b/, "brick"));
  const own = finish ? text.replace(COPIED_WORD, " ") : text;
  const named = GUIDE_WORDS.filter(([, pattern]) => pattern.test(own))
    .map(([material]) => material)
    .filter((material) => !finish || !COPIED.has(material));
  const timberOnly = named.every((material) => material === "timber" || material === "softwood");
  return timberOnly && text.replace(TIMBER_WORDS, "").trim() ? [] : named;
};

/**
 * Whether the guide says anything about a material. The catch-all row counts
 * only when someone picked it: the guide has no value for a ceramic tile, so
 * nothing but a reference reading can say when one is dry.
 */
export function hasGuideValue(surfaceType: string | null | undefined): boolean {
  const text = words(surfaceType);
  return CHOSEN_OTHER.test(text) || guideRowsNamed(text).length > 0;
}

/**
 * A name can hold two materials' words: "wood-look vinyl", "wood fibre
 * insulation". The one with the lowest guide value is used, so an unclear name
 * never makes a wet reading pass.
 */
export function guideMaterial(surfaceType: string | null | undefined): string {
  const dry = (material: string) =>
    MOISTURE_GUIDE_VALUES.find((s) => s.material === material)!.dryThreshold;
  return guideRowsNamed(words(surfaceType)).sort((a, b) => dry(a) - dry(b))[0] ?? "other";
}

/** The guide row for a material or surface type (falls back to "other"). */
export function getDryStandard(material: string): DryStandard {
  const key = guideMaterial(material);
  return (
    MOISTURE_GUIDE_VALUES.find((s) => s.material === key) ??
    MOISTURE_GUIDE_VALUES.find((s) => s.material === "other")!
  );
}

export type MoistureStatus = "dry" | "drying" | "wet";

/**
 * A reading's status against the job's goal. "unresolved": its reference is on
 * another meter scale, or its material has neither a reference nor a guide
 * value, so nobody can tell yet, however high or low it reads.
 */
export type GoalStatus = MoistureStatus | "unresolved";

/**
 * Status of a reading. With a reference reading the goal is that reading:
 * at or below it is dry. Above it, the guide's wet band only sets the colour
 * (drying or wet); it never moves the goal.
 */
export function getMoistureStatus(
  level: number,
  material: string = "other",
  referenceMc?: number | null,
): MoistureStatus {
  const std = getDryStandard(material);
  if (typeof referenceMc === "number" && Number.isFinite(referenceMc)) {
    if (level <= referenceMc) return "dry";
    return level > Math.max(std.wetThreshold, referenceMc) ? "wet" : "drying";
  }
  if (level <= std.dryThreshold) return "dry";
  if (level <= std.wetThreshold) return "drying";
  return "wet";
}

// ── Reference readings ───────────────────────────────────────────────────────

export type DryingGoalBasis = "reference" | "guide";

export interface DryingGoal {
  target: number;
  basis: DryingGoalBasis;
  /**
   * The job has a reference for this material, but on another meter scale. The
   * target is then only the guide, and the reading can't be called at goal.
   */
  otherScale?: true;
  /** The material has no reference and no guide value: there is no goal yet. */
  noGuide?: true;
  /** Nobody can say which of several pinned points it is of, so it is held to nothing. */
  unplaced?: true;
}

/** Whether a reading can be held to this goal at all. */
export const canCompare = (goal: DryingGoal): boolean =>
  !goal.otherScale && !goal.noGuide && !goal.unplaced;

/** What `dryingPoints` found out about a reading that stops it being judged. */
export interface ReadingMarks {
  /** It could be of any of several pinned points. */
  unplaced?: true;
  /** Both meter scales are in use on the job and nobody can tell which this is on. */
  scaleUnclear?: true;
}

/**
 * A reading nobody can place says nothing about any one point, high or low. One
 * on an unknown scale is only judged by a reference that covers both scales.
 */
const heldIfUnclear = (goal: DryingGoal, reading: ReadingMarks): DryingGoal => ({
  ...goal,
  ...(reading.scaleUnclear && goal.basis === "guide" && !goal.noGuide && { otherScale: true as const }),
  ...(reading.unplaced && { unplaced: true as const }),
});

/**
 * `unit` is a required key (RA-8508 review): a reader that does not select the
 * unit cannot pass its rows here, so an RH reading can never silently become a
 * moisture-content reference. `null` means no unit was recorded.
 */
export interface ReferenceCandidate {
  surfaceType?: string | null;
  moistureLevel?: number | null;
  isBaseline: boolean | null | undefined;
  unit: string | null | undefined;
  invalidatedAt: Date | string | null | undefined;
  recordedAt?: Date | string | null;
  createdAt?: Date | string | null;
}

/**
 * Other names for the same material. Only true synonyms: a reference reading
 * sets the goal for like material, so "plywood" never stands in for "timber".
 */
const SAME_MATERIAL: ReadonlyArray<readonly [names: RegExp, material: string]> = [
  [/\b(plaster( board)?|dry ?wall|gyprock|gibboard|sheet ?rock|(gypsum|gib)( board)?)\b/g, "plasterboard"],
  [/\b(hardwood|wood|wooden)\b/g, "timber"],
  [/\bpine\b/g, "softwood"],
  [/\b(particle board|chip ?board)\b/g, "particleboard"],
  [/\b(lvt|lvp|lino|linoleum)\b/g, "vinyl"],
];

/**
 * One spelling for a surface: "Plaster  board wall" and "Gyprock wall" are the
 * same surface. A timber floor and a timber wall stay two surfaces, so this is
 * what tells monitored points apart.
 */
export function surfaceKey(surfaceType: string | null | undefined): string {
  const name = SAME_MATERIAL.reduce(
    (text, [names, material]) => text.replace(names, material),
    words(surfaceType),
  );
  // "Gyprock (plasterboard)" says the same thing twice.
  return name.replace(/\b(\p{L}+)( \1\b)+/gu, "$1");
}

/** Words for where a material is, which don't change what it is. */
const PLACE_WORDS =
  /\b(sub ?floor|floor|flooring|floorboards?|walls?|ceilings?|skirtings?( boards?)?|frames?|framing|studs?|joists?|sheets?|sheeting|lining|architraves?|slabs?|planks?)\b/g;

/** The material alone: a timber floor and a timber wall are both timber. */
function materialKey(surface: string): string {
  const material = words(surfaceKey(surface).replace(PLACE_WORDS, " "));
  // "Other floor" and "Other wall" name no material, so neither speaks for the other.
  return !material || /^(other|unknown|unsure|not sure|misc|mixed|various|n a)( unknown)?$/.test(material)
    ? surfaceKey(surface)
    : material;
}

/**
 * A reference that doesn't name its scale, on a job where both are in use. It
 * could be on either, so it sets no goal until someone records its scale.
 */
const SCALE_UNKNOWN = "scale not recorded";

/** A reference's name: its surface, then its meter scale: "timber (WME)". */
const referenceName = (surface: string, scale: MeterScale | null) =>
  scale ? `${surface} (${scale})` : surface;

/** `surfaceKey` leaves no brackets in a name, so the scale always reads back. */
function parseReferenceName(name: string): {
  surface: string;
  scale: MeterScale | null;
  scaleUnknown?: true;
} {
  if (name.endsWith(` (${SCALE_UNKNOWN})`)) {
    const surface = surfaceKey(name.slice(0, -SCALE_UNKNOWN.length - 3));
    return { surface, scale: null, scaleUnknown: true };
  }
  const [, surface, scale] = /^(.*) \((WME|% MC)\)$/.exec(name) ?? [];
  return scale
    ? { surface: surfaceKey(surface), scale: scale as MeterScale }
    : { surface: surfaceKey(name), scale: null };
}

/**
 * How many different surfaces the job has a usable reference reading for. One
 * whose meter scale nobody can tell sets no goal, so it isn't one.
 */
export function referencedSurfaceCount(references: Record<string, number>): number {
  const usable = Object.keys(references).map(parseReferenceName).filter((r) => !r.scaleUnknown);
  return new Set(usable.map((r) => r.surface)).size;
}

/**
 * The job's reference reading for a reading: one taken on the same surface,
 * else the lowest taken on the same material somewhere else in the building.
 *
 * Only a reference on the reading's own meter scale applies. One that doesn't
 * say its scale never applies to a reading that does. A reading with no scale
 * could be on either, so it needs a reference that covers both: it is held to
 * the lower of the two goals it would then have.
 */
export function referenceFor(
  references: Record<string, number>,
  surfaceType: string | null | undefined,
  unit: string | null | undefined,
): number | undefined {
  const surface = surfaceKey(surfaceType);
  const like = likeReferences(references, surfaceType);
  const lowest = (scale: MeterScale | null) => {
    const onScale = like.filter((r) => r.scale === scale && !r.scaleUnknown);
    const same = onScale.filter((r) => r.surface === surface);
    const chosen = same.length > 0 ? same : onScale;
    return chosen.length > 0 ? Math.min(...chosen.map((r) => r.mc)) : undefined;
  };
  const scale = meterScale(unit);
  if (scale) return lowest(scale);
  const unknown = lowest(null);
  const possible = [lowest("WME") ?? unknown, lowest("% MC") ?? unknown];
  return possible.every((mc) => mc !== undefined) ? Math.min(...possible) : undefined;
}

/**
 * The job's references for a reading's material, whatever scale they are on:
 * the material itself, else any that share its guide row, such as "timber floor"
 * for "timber door". One of those is like material, but not surely the same, so
 * it can only ever make the goal stricter (`resolveDryingGoal`).
 */
function likeReferences(
  references: Record<string, number>,
  surfaceType: string | null | undefined,
) {
  const material = materialKey(surfaceKey(surfaceType));
  const all = Object.entries(references)
    .map(([name, mc]) => ({ ...parseReferenceName(name), mc }))
    .filter((r) => Number.isFinite(r.mc));
  const same = all.filter((r) => materialKey(r.surface) === material);
  if (same.length > 0) return same;
  const rows = guideRowsNamed(words(surfaceType));
  return all.filter((r) => guideRowsNamed(r.surface).some((row) => rows.includes(row)));
}

/** Whether the job has a reference for this very material, on any scale. */
const hasOwnReference = (references: Record<string, number>, surfaceType: string) =>
  likeReferences(references, surfaceType).some(
    (r) => materialKey(r.surface) === materialKey(surfaceType),
  );

/**
 * The one rule for which readings count as drying progress: not a reference
 * (baseline) reading and not invalidated. Every reader filters with this.
 */
export function isProgressReading(r: {
  // Required keys (RA-8508 review): a reader must select both, or pass an
  // explicit null when its query already excludes invalidated rows.
  isBaseline: boolean | null | undefined;
  invalidatedAt: Date | string | null | undefined;
}): boolean {
  return !r.isBaseline && !r.invalidatedAt;
}

function timestamp(r: ReferenceCandidate): number {
  const raw = r.recordedAt ?? r.createdAt;
  if (!raw) return 0;
  const t = raw instanceof Date ? raw.getTime() : new Date(raw).getTime();
  return Number.isFinite(t) ? t : 0;
}

/**
 * Reference reading per surface and meter scale: the newest valid baseline
 * reading (`isBaseline`, not invalidated, moisture-content unit) for them.
 * `referenceFor` finds the one that applies to a reading.
 * Relative-humidity and other non-MC readings are never used
 * (lib/moisture/units.ts owns that rule).
 */
export function pickReferenceReadings(
  readings: ReadonlyArray<ReferenceCandidate>,
): Record<string, number> {
  const newest = new Map<string, { mc: number; at: number }>();
  const scales = new Set(
    readings.filter((r) => !r.invalidatedAt).map((r) => meterScale(r.unit)).filter(Boolean),
  );
  for (const r of readings) {
    if (!r.isBaseline || r.invalidatedAt) continue;
    if (!isMoistureContentUnit(r.unit)) continue;
    const mc = r.moistureLevel;
    if (typeof mc !== "number" || !Number.isFinite(mc)) continue;
    const surface = surfaceKey(r.surfaceType);
    if (!surface) continue;
    const scale = meterScale(r.unit);
    const key =
      !scale && scales.size > 1 ? `${surface} (${SCALE_UNKNOWN})` : referenceName(surface, scale);
    const at = timestamp(r);
    const prev = newest.get(key);
    // At the same time, the drier reference: the stricter goal.
    if (!prev || at > prev.at || (at === prev.at && mc < prev.mc)) newest.set(key, { mc, at });
  }
  const out: Record<string, number> = {};
  for (const [key, v] of newest) out[key] = v.mc;
  return out;
}

/**
 * The drying goal for a material: the reference reading when one exists,
 * otherwise the stored target (a guide snapshot) or the guide value. A
 * reference applies only to a moisture-content reading (`unit`); an RH or
 * temperature reading keeps the guide behaviour it had before RA-8508.
 */
export function resolveDryingGoal(
  material: string,
  references: Record<string, number> = {},
  storedTarget?: number | null,
  unit?: string | null,
): DryingGoal {
  const isMoisture = isMoistureContentUnit(unit);
  const ref = isMoisture ? referenceFor(references, material, unit) : undefined;
  const stored = typeof storedTarget === "number" && Number.isFinite(storedTarget);
  const target = stored ? storedTarget : getDryStandard(material).dryThreshold;
  if (ref !== undefined && (ref <= target || hasOwnReference(references, material))) {
    return { target: ref, basis: "reference" };
  }
  const goal: DryingGoal = { target, basis: "guide" };
  if (!isMoisture) return goal;
  if (ref === undefined && likeReferences(references, material).length > 0) {
    return { ...goal, otherScale: true };
  }
  return stored || hasGuideValue(material) ? goal : { ...goal, noGuide: true };
}

export interface MonitoredReading {
  id?: string;
  location: string;
  surfaceType: string;
  depth?: string | null;
  sketchRoomId?: string | null;
  /** Where the reading is pinned on the plan, 0 to 1. */
  mapX?: number | null;
  mapY?: number | null;
  moistureLevel: number;
  /** Required key: see ReferenceCandidate. */
  unit: string | null | undefined;
  /** The unit was worked out from the point's other readings (`withPointScales`). */
  unitAssumed?: true;
  unplaced?: true;
  scaleUnclear?: true;
  recordedAt?: Date | string | null;
  createdAt?: Date | string | null;
}

export interface DryingGoalGap {
  id?: string;
  location: string;
  surfaceType: string;
  depth?: string | null;
  mapX?: number | null;
  mapY?: number | null;
  unit?: string | null;
  unitAssumed?: true;
  moistureLevel: number;
  target: number;
  basis: DryingGoalBasis;
  gap: number;
}

export interface DryingGoalEvaluation {
  failing: DryingGoalGap[];
  /** Readings with nothing to hold them to: neither failing nor at goal. */
  notCompared: Array<{ reading: MonitoredReading; goal: DryingGoal }>;
  snapshot: Array<Record<string, unknown>>;
  /** Distinct bases used across all readings, reference first. */
  bases: DryingGoalBasis[];
}

/**
 * Stored snapshot keys are guide material keys ("plasterboard"); this matches
 * them to a reading's surfaceType ignoring case and spaces.
 */
export function storedTargetsByMaterial(storedTargets: unknown): Record<string, number> {
  const stored: Record<string, number> = {};
  for (const [k, v] of Object.entries((storedTargets ?? {}) as Record<string, number>)) {
    stored[surfaceKey(k)] = v;
  }
  return stored;
}

/** The stored goal for a surface type: its own name's, else its guide row's. */
export function storedTargetFor(
  stored: Record<string, number>,
  surfaceType: string,
): number | undefined {
  return (
    stored[surfaceKey(surfaceType)] ??
    // The stored catch-all goal is only for a material someone called "Other",
    // so "Other wall" doesn't get it either.
    (CHOSEN_OTHER.test(materialKey(surfaceType)) ? undefined : stored[materialKey(surfaceType)]) ??
    (hasGuideValue(surfaceType) ? stored[guideMaterial(surfaceType)] : undefined)
  );
}

/** Evaluates monitored readings against their drying goals (reference first). */
export function evaluateDryingGoal(
  readings: ReadonlyArray<MonitoredReading>,
  storedTargets: Record<string, number> = {},
  references: Record<string, number> = {},
): DryingGoalEvaluation {
  const failing: DryingGoalGap[] = [];
  const notCompared: DryingGoalEvaluation["notCompared"] = [];
  const snapshot: Array<Record<string, unknown>> = [];
  const used = new Set<DryingGoalBasis>();
  const stored = storedTargetsByMaterial(storedTargets);
  for (const r of readings) {
    const goal = heldIfUnclear(
      resolveDryingGoal(r.surfaceType, references, storedTargetFor(stored, r.surfaceType), r.unit),
      r,
    );
    const comparable = canCompare(goal);
    if (comparable) used.add(goal.basis);
    else notCompared.push({ reading: r, goal });
    snapshot.push({
      id: r.id,
      location: r.location,
      surfaceType: r.surfaceType,
      depth: r.depth,
      sketchRoomId: r.sketchRoomId,
      mapX: r.mapX,
      mapY: r.mapY,
      unit: r.unit,
      unitAssumed: r.unitAssumed,
      moistureLevel: r.moistureLevel,
      target: comparable ? goal.target : null,
      targetBasis: comparable ? goal.basis : null,
      timestamp: r.recordedAt ?? r.createdAt,
    });
    // Written so that a level that isn't a real figure never passes.
    if (comparable && !(r.moistureLevel >= 0 && r.moistureLevel <= goal.target)) {
      failing.push({
        id: r.id,
        location: r.location,
        surfaceType: r.surfaceType,
        depth: r.depth,
        mapX: r.mapX,
        mapY: r.mapY,
        unit: r.unit,
        ...(r.unitAssumed && { unitAssumed: true as const }),
        moistureLevel: r.moistureLevel,
        target: goal.target,
        basis: goal.basis,
        gap: parseFloat((r.moistureLevel - goal.target).toFixed(2)),
      });
    }
  }
  const bases = (["reference", "guide"] as const).filter((b) => used.has(b));
  return { failing, notCompared, snapshot, bases };
}

// ── Report rows (PDF Sections 4 and 9) ───────────────────────────────────────

export type MoistureRowStatus = "WITHIN GOAL" | "MONITORING" | "ABOVE GOAL" | "NOT COMPARED" | "REFERENCE" | "WITHDRAWN" | "—";

export interface MoistureRowInput {
  material?: string | null;
  surfaceType?: string | null;
  moistureLevel?: number | string | null;
  isBaseline?: boolean | null;
  /** Required key: see ReferenceCandidate. */
  unit: string | null | undefined;
}

/**
 * Status of one progress reading against its drying goal (reference first,
 * then the stored snapshot, then the guide). Every reader that colours or
 * counts a reading calls this; none compares numbers itself. A reading with
 * nothing to compare it with is "unresolved", never dry and never wet.
 */
export function readingGoalStatus(
  reading: {
    surfaceType: string;
    moistureLevel: number;
    unit: string | null | undefined;
  } & ReadingMarks,
  references: Record<string, number>,
  storedTarget?: number | null,
): { goal: DryingGoal; status: GoalStatus } {
  const goal = heldIfUnclear(
    resolveDryingGoal(reading.surfaceType, references, storedTarget, reading.unit),
    reading,
  );
  if (!canCompare(goal)) return { goal, status: "unresolved" };
  return {
    goal,
    status: getMoistureStatus(reading.moistureLevel, reading.surfaceType, goal.target),
  };
}

/** A drying goal as people read it, on the scale it is measured on. */
export function goalText(goal: DryingGoal, unit: string | null | undefined): string {
  if (goal.otherScale) return "Needs a matching reference";
  if (goal.unplaced) return "Needs a clear place on the plan";
  return goal.noGuide ? "Needs a reference" : `≤${moistureText(goal.target, unit)}`;
}

/** The goal as shown beside a reading: "reference ≤12% WME". */
export function goalLabel(goal: DryingGoal, unit: string | null | undefined): string {
  return canCompare(goal) ? `${goal.basis} ${goalText(goal, unit)}` : goalText(goal, unit).toLowerCase();
}

/**
 * Goal text and status for one moisture table row, from the owner's goal
 * (reference first, then the guide). A reference reading is labelled as one
 * and never judged against itself. A humidity or temperature reading has no
 * drying goal, so it gets no verdict.
 */
export function moistureRowGoal(
  row: MoistureRowInput,
  references: Record<string, number>,
  materialTargets?: unknown,
): { goalText: string; status: MoistureRowStatus; basis: DryingGoalBasis; goal?: DryingGoal } {
  if (!isMoistureContentUnit(row.unit)) return { goalText: "—", status: "—", basis: "guide" };
  const material = row.surfaceType || row.material;
  // Only a material someone recorded has a goal, and "Other" is one they chose.
  if (!material?.trim()) {
    return {
      goalText: "Needs a material",
      status: row.isBaseline ? "REFERENCE" : "NOT COMPARED",
      basis: "guide",
    };
  }
  const target = storedTargetFor(storedTargetsByMaterial(materialTargets), material);
  const goal = resolveDryingGoal(material, references, target, row.unit);
  const base = { goalText: goalText(goal, row.unit), basis: goal.basis, goal };
  if (row.isBaseline) return { ...base, status: "REFERENCE" };
  const level = typeof row.moistureLevel === "number" ? row.moistureLevel : parseFloat(String(row.moistureLevel ?? ""));
  if (!Number.isFinite(level)) return { ...base, status: "—" };
  const { status } = readingGoalStatus(
    { surfaceType: material, moistureLevel: level, unit: row.unit },
    references,
    target,
  );
  return { ...base, status: ROW_STATUS[status] };
}

export const ROW_STATUS: Record<GoalStatus, MoistureRowStatus> = {
  dry: "WITHIN GOAL",
  drying: "MONITORING",
  wet: "ABOVE GOAL",
  unresolved: "NOT COMPARED",
};

export interface DryingGoalTableRow {
  material: string;
  /** Null when the material has no reference and the guide has no value for it. */
  target: number | null;
  /** The meter scale the goal is on; null when nobody recorded it. */
  scale: MeterScale | null;
  /** "typed": a limit someone entered beside a reading, not one anybody measured. */
  basis: DryingGoalBasis | "typed";
  /** Why there is no figure: "Needs a clear place on the plan". */
  needs?: string;
}

/**
 * The drying goal table: one row per material and meter scale with a reference
 * reading, plus a row for every monitored material without one of its own. A
 * goal that can't be compared is never printed as a figure. With no readings at
 * all, the full guide table.
 *
 * `materialTargets` are the goals stored for the job, which the readings are
 * judged by where there is no reference. Give it the readings as they were
 * judged (`judgeReadings`), so the table and the readings say the same.
 */
export function dryingGoalTableRows(
  readings: ReadonlyArray<ReferenceCandidate & ReadingMarks>,
  materialTargets?: unknown,
): DryingGoalTableRow[] {
  const stored = storedTargetsByMaterial(materialTargets);
  const references = pickReferenceReadings(readings);
  const rows: DryingGoalTableRow[] = Object.entries(references).map(([name, target]) => {
    const { surface, scale, scaleUnknown } = parseReferenceName(name);
    return {
      material: surface,
      target: scaleUnknown ? null : target,
      scale,
      basis: "reference" as const,
    };
  });
  const seen = new Set<string>();
  for (const r of readings) {
    if (!isProgressReading(r) || !isMoistureContentUnit(r.unit)) continue;
    const key = surfaceKey(r.surfaceType);
    if (!key || hasOwnReference(references, key)) continue;
    const goal = heldIfUnclear(
      resolveDryingGoal(key, references, storedTargetFor(stored, key), r.unit),
      r,
    );
    // A guide value is on no one scale; a goal from a like reference is on its own.
    const scale = goal.basis === "reference" ? meterScale(r.unit) : null;
    const target = canCompare(goal) ? goal.target : null;
    const name = JSON.stringify([key, target, scale]);
    if (seen.has(name)) continue;
    seen.add(name);
    rows.push({
      material: key,
      target,
      scale,
      basis: goal.basis,
      ...(target === null && { needs: goalText(goal, r.unit) }),
    });
  }
  if (rows.length === 0) {
    return MOISTURE_GUIDE_VALUES.map((g) => ({
      material: g.label,
      target: g.dryThreshold,
      scale: null,
      basis: "guide" as const,
    }));
  }
  return rows;
}

// ── Charts (RA-8509) ─────────────────────────────────────────────────────────

export interface ChartReadingGoal extends DryingGoal {
  status: GoalStatus;
}

/**
 * Goal and status of one reading on a chart or map. The job's reference
 * reading for the reading's material wins (`references` comes from
 * `pickReferenceReadings`). Without one, the goal set for the job applies when
 * the reading carries it as `target`, then the material's own guide row.
 */
export function chartReadingGoal(
  reading: {
    surfaceType: string;
    moistureLevel: number;
    unit?: string | null;
    target?: number | null;
  } & ReadingMarks,
  references: Record<string, number> = {},
): ChartReadingGoal {
  const { goal, status } = readingGoalStatus(
    { ...reading, unit: reading.unit },
    references,
    reading.target,
  );
  return { ...goal, status };
}

export interface ChartReferenceLine {
  /** Surface type as the readings name it (first spelling seen). */
  material: string;
  /** The meter scale the line is on; null when the readings don't record one. */
  scale: MeterScale | null;
  /** Unlike any other line's, so it can be matched to its readings: "Timber (WME)". */
  label: string;
  target: number;
}

/**
 * The reference lines a chart draws: one per material and meter scale on the
 * chart that has a reference reading, in the order the materials first appear. An empty result
 * means the chart has no reference reading and draws its guide line instead.
 */
export function chartReferenceLines(
  readings: Iterable<
    { surfaceType: string; unit?: string | null; target?: number | null } & ReadingMarks
  >,
  references: Record<string, number> = {},
): ChartReferenceLine[] {
  const lines: ChartReferenceLine[] = [];
  const seen = new Set<string>();
  for (const { surfaceType, unit, target: ownTarget, ...marks } of readings) {
    const goal = heldIfUnclear(resolveDryingGoal(surfaceType, references, ownTarget, unit), marks);
    const target = canCompare(goal) && goal.basis === "reference" ? goal.target : undefined;
    const scale = meterScale(unit);
    const key = JSON.stringify([materialKey(surfaceType), scale, target]);
    if (target === undefined || seen.has(key)) continue;
    seen.add(key);
    const material = surfaceType.trim();
    lines.push({ material, scale, label: referenceName(material, scale), target });
  }
  return lines;
}

/**
 * The one guide value every reading on a chart shares, or null when they
 * differ: a line for timber drawn across plasterboard would call it dry. Also
 * null when a reading on the chart can't be held to a guide at all.
 */
export function chartSharedGuide(
  readings: ReadonlyArray<Parameters<typeof chartReadingGoal>[0]>,
  references: Record<string, number>,
): number | null {
  const goals = readings.map((r) => chartReadingGoal(r, references));
  if (!goals.every(canCompare)) return null;
  const values = new Set(goals.map((goal) => goal.target));
  return values.size === 1 ? [...values][0] : null;
}

/** What a chart without a reference line says about its guide. */
export function chartGuideText(
  readings: ReadonlyArray<Parameters<typeof chartReadingGoal>[0]>,
  references: Record<string, number>,
): string {
  const guide = chartSharedGuide(readings, references);
  if (guide !== null) {
    // Named only when every reading was taken on it.
    const scales = new Set(readings.map((r) => meterScale(r.unit)));
    return `Guide ≤${moistureText(guide, scales.size === 1 ? [...scales][0] : null)}`;
  }
  return readings.every((r) => canCompare(chartReadingGoal(r, references)))
    ? "Guide: each material's own"
    : "Some readings need a reference reading first";
}

// ── Plain-English wording for messages, certificates and reports ─────────────

/** Says what the goals were measured against, without naming any standard. */
export function dryingGoalBasisText(bases: ReadonlyArray<DryingGoalBasis>): string {
  const ref = bases.includes("reference");
  const guide = bases.includes("guide");
  if (ref && !guide) return "the job's reference readings from unaffected like material";
  if (ref && guide)
    return "the job's reference readings where recorded, and starting guide values (not a standard) for materials without one";
  return "starting guide values only (not a standard); no reference reading was recorded for these materials";
}

export function dryingGoalProgressMessage(failingCount: number): string {
  return `${failingCount} reading(s) still above their drying goal. Continue drying.`;
}

export function dryingGoalAchievedMessage(
  readingCount: number,
  totalDryingDays: number,
  bases: ReadonlyArray<DryingGoalBasis>,
): string {
  return `All ${readingCount} moisture readings are at or below their drying goal, measured against ${dryingGoalBasisText(bases)}. Drying complete in ${totalDryingDays} day(s).`;
}

export function dryingGoalCertificate(
  achievedAtIso: string | undefined,
  totalDryingDays: number | null | undefined,
  bases: ReadonlyArray<DryingGoalBasis>,
): string {
  return `Drying Goal: ACHIEVED — ${achievedAtIso ?? "date not recorded"} — All materials at or below their drying goal, measured against ${dryingGoalBasisText(bases)} — ${totalDryingDays ?? "?"} day(s) drying`;
}

/** Short form of the basis, for badges and labels. Names no standard. */
export const DRYING_GOAL_BASIS_SHORT = "Goal: reference reading, else guide";

/** Neutral value written to new DryingGoalRecord rows in place of a standard citation. */
export const DRYING_GOAL_BASIS_RECORD =
  "Reference reading from unaffected like material where recorded; otherwise starting guide value (not a standard)";

export const STATUS_COLORS: Record<
  GoalStatus,
  { text: string; bg: string; border: string; dot: string }
> = {
  dry: {
    text: "text-emerald-600 dark:text-emerald-400",
    bg: "bg-emerald-50 dark:bg-emerald-500/10",
    border: "border-emerald-300 dark:border-emerald-500/40",
    dot: "#10b981",
  },
  drying: {
    text: "text-amber-600 dark:text-amber-400",
    bg: "bg-amber-50 dark:bg-amber-500/10",
    border: "border-amber-300 dark:border-amber-500/40",
    dot: "#f59e0b",
  },
  wet: {
    text: "text-rose-600 dark:text-rose-400",
    bg: "bg-rose-50 dark:bg-rose-500/10",
    border: "border-rose-300 dark:border-rose-500/40",
    dot: "#ef4444",
  },
  unresolved: {
    text: "text-slate-600 dark:text-slate-300",
    bg: "bg-slate-100 dark:bg-slate-500/10",
    border: "border-slate-300 dark:border-slate-500/40",
    dot: "#64748b",
  },
};
