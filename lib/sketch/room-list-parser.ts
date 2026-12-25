/**
 * Quick room entry: turn a typed or dictated room list into measured rooms.
 *
 *   "Kitchen 4.2x3.6, Lounge 5 by 4, Bed 2 3000x3200, Ensuite 2.4x1.8 h2.7"
 *
 * Pure and dependency-free, so the editor, tests and any future voice path
 * share one reading of the same text. Nothing here guesses a size: an entry
 * without a usable size is returned in `needsSize`, never placed.
 *
 * Units: metres by default. A value of 100 or more with no unit is read as
 * millimetres (tape and laser readouts), so "3600 x 4200" is 3.6 m x 4.2 m.
 * A bare value between 30 and 100 is ambiguous (cm? a typo?) and is refused.
 */

export type RoomZone =
  | "living"
  | "kitchen"
  | "wet"
  | "sleep"
  | "circulation"
  | "service"
  | "outdoor"
  | "other";

export interface ParsedRoom {
  /** As the technician wrote it, first letter capitalised. */
  name: string;
  lengthM: number;
  widthM: number;
  /** Ceiling height when given ("h2.7", "x 2.7", "ceiling 2.7"). */
  heightM: number | null;
  zone: RoomZone;
  /** True when only an area was given and the room is drawn square. */
  shapeAssumed: boolean;
}

export interface RoomListParseResult {
  rooms: ParsedRoom[];
  /** Room names that were written without a usable size. */
  needsSize: string[];
  /** Plain-English problems, one per refused entry. */
  problems: string[];
}

/** Smallest and largest side accepted, in metres. */
export const MIN_SIDE_M = 0.5;
export const MAX_SIDE_M = 30;
const MIN_HEIGHT_M = 1.8;
const MAX_HEIGHT_M = 6;

const NUM = String.raw`(\d+(?:[.,]\d+)?)`;
const UNIT = String.raw`\s*(mm|cm|m)?`;
const BY = String.raw`\s*(?:x|×|\*|by)\s*`;
/** L x W, optionally x H. */
const DIMS = new RegExp(
  String.raw`(?<![\d.,])${NUM}${UNIT}${BY}${NUM}${UNIT}(?:${BY}${NUM}${UNIT})?(?![\d])`,
  "gi",
);
/** "12 m2", "12m²", "12 sqm", "12 sq m". */
const AREA = new RegExp(
  String.raw`(?<![\d.,])${NUM}\s*(?:m2|m²|sqm|sq\.?\s*m)(?![a-z0-9])`,
  "gi",
);
/** "h2.7", "h 2.7", "ceiling 2.7", "ceilings 2.55m", "2.7 high", "@2.7". */
const HEIGHT_BEFORE = new RegExp(
  String.raw`(?:\bh|\bceilings?|@)\s*:?\s*${NUM}${UNIT}`,
  "i",
);
const HEIGHT_AFTER = new RegExp(String.raw`${NUM}${UNIT}\s*high\b`, "i");

const ZONE_RULES: Array<[RoomZone, RegExp]> = [
  ["wet", /\b(bath|bathroom|ensuite|en-suite|en suite|wc|toilet|powder|laundry|ldry|shower)\b/i],
  ["kitchen", /\b(kitchen|kitch|scullery|butler'?s? pantry|pantry)\b/i],
  ["sleep", /\b(bed|bedroom|bdrm|master|mbr|nursery|guest|study|office)\b/i],
  ["circulation", /\b(hall|hallway|entry|foyer|corridor|passage|landing|stair|stairs|stairwell)\b/i],
  ["service", /\b(garage|carport|store|storage|workshop|plant|robe|wir|linen)\b/i],
  ["outdoor", /\b(alfresco|patio|deck|verandah|veranda|balcony|porch|courtyard)\b/i],
  ["living", /\b(lounge|living|family|dining|meals|rumpus|theatre|media|sitting|games|retreat)\b/i],
];

/** Which part of the house a room belongs to, from its name. */
export function roomZoneFor(name: string): RoomZone {
  for (const [zone, re] of ZONE_RULES) if (re.test(name)) return zone;
  return "other";
}

function toNumber(raw: string): number {
  return parseFloat(raw.replace(",", "."));
}

/** Metres from a value and its optional unit; null when ambiguous. */
function toMetres(raw: string, unit: string | undefined): number | null {
  const n = toNumber(raw);
  if (!Number.isFinite(n) || n <= 0) return null;
  const u = unit?.toLowerCase();
  if (u === "mm") return n / 1000;
  if (u === "cm") return n / 100;
  if (u === "m") return n;
  if (n >= 100) return n / 1000;
  if (n > MAX_SIDE_M) return null;
  return n;
}

function round2(n: number): number {
  return Math.round(n * 100) / 100;
}

/**
 * Sides are kept to the millimetre: a tape or laser reads to the millimetre,
 * and the drawn area is what the plan bills, so it must match what was
 * recorded (a 12.96 m² room must not become 13.03 m²).
 */
function roundMm(n: number): number {
  return Math.round(n * 1000) / 1000;
}

function cleanName(raw: string): string {
  const name = raw
    .replace(/^[\s,;:.\-–—&+]+|[\s,;:.\-–—&+=]+$/g, "")
    .replace(/^(and|then|plus)\s+/i, "")
    .replace(/\s+(is|was|at|measures|measuring)$/i, "")
    .replace(/\s+/g, " ")
    .trim();
  return name ? name.charAt(0).toUpperCase() + name.slice(1) : "";
}

function readHeight(text: string): number | null {
  const m = text.match(HEIGHT_BEFORE) ?? text.match(HEIGHT_AFTER);
  if (!m) return null;
  const h = toMetres(m[1], m[2]);
  return h != null && h >= MIN_HEIGHT_M && h <= MAX_HEIGHT_M ? round2(h) : null;
}

function stripHeight(text: string): string {
  return text.replace(HEIGHT_BEFORE, " ").replace(HEIGHT_AFTER, " ");
}

interface SizeHit {
  start: number;
  end: number;
  lengthM: number | null;
  widthM: number | null;
  heightM: number | null;
  shapeAssumed: boolean;
  raw: string;
}

function sizeHits(segment: string): SizeHit[] {
  const hits: SizeHit[] = [];
  for (const m of segment.matchAll(DIMS)) {
    const unitL = m[2] ?? m[4] ?? m[6];
    const unitW = m[4] ?? m[2] ?? m[6];
    const l = toMetres(m[1], unitL);
    const w = toMetres(m[3], unitW);
    let h: number | null = null;
    if (m[5]) {
      const hm = toMetres(m[5], m[6] ?? unitL);
      if (hm != null && hm >= MIN_HEIGHT_M && hm <= MAX_HEIGHT_M) h = round2(hm);
    }
    hits.push({
      start: m.index ?? 0,
      end: (m.index ?? 0) + m[0].length,
      lengthM: l,
      widthM: w,
      heightM: h,
      shapeAssumed: false,
      raw: m[0].trim(),
    });
  }
  for (const m of segment.matchAll(AREA)) {
    const start = m.index ?? 0;
    if (hits.some((h) => start >= h.start && start < h.end)) continue;
    const area = toNumber(m[1]);
    const side = Number.isFinite(area) && area > 0 ? roundMm(Math.sqrt(area)) : null;
    hits.push({
      start,
      end: start + m[0].length,
      lengthM: side,
      widthM: side,
      heightM: null,
      shapeAssumed: true,
      raw: m[0].trim(),
    });
  }
  return hits.sort((a, b) => a.start - b.start);
}

/**
 * Split on new lines, semicolons, and commas that start a new word. A comma
 * between digits ("4,2") is a decimal comma and is kept.
 */
function splitEntries(text: string): string[] {
  return text
    .split(/\r?\n|;|,(?=\s*[A-Za-z])|•/)
    .map((s) => s.trim())
    .filter(Boolean);
}

function validSide(n: number | null): n is number {
  return n != null && n >= MIN_SIDE_M && n <= MAX_SIDE_M;
}

/** Read a free-text room list. Order of rooms is preserved. */
export function parseRoomList(text: string): RoomListParseResult {
  const rooms: ParsedRoom[] = [];
  const needsSize: string[] = [];
  const problems: string[] = [];

  for (const segment of splitEntries(text ?? "")) {
    const height = readHeight(segment);
    const body = stripHeight(segment);
    const hits = sizeHits(body);

    if (hits.length === 0) {
      const name = cleanName(body);
      if (name && /[a-z]/i.test(name)) needsSize.push(name);
      continue;
    }

    // Several sizes in one segment ("kitchen 4x3 lounge 5x4"): the text
    // before each size names that room.
    let cursor = 0;
    for (const hit of hits) {
      const name = cleanName(body.slice(cursor, hit.start)) || `Room ${rooms.length + 1}`;
      cursor = hit.end;
      if (!validSide(hit.lengthM) || !validSide(hit.widthM)) {
        problems.push(
          `${name}: "${hit.raw}" is not a size between ${MIN_SIDE_M} m and ${MAX_SIDE_M} m. Write metres (4.2x3.6) or millimetres (4200x3600).`,
        );
        continue;
      }
      rooms.push({
        name,
        lengthM: roundMm(hit.lengthM),
        widthM: roundMm(hit.widthM),
        heightM: hit.heightM ?? height,
        zone: roomZoneFor(name),
        shapeAssumed: hit.shapeAssumed,
      });
    }
  }

  return { rooms, needsSize, problems };
}

/** A room already recorded on the inspection (an affected area). */
export interface RoomSeed {
  name: string;
  areaM2: number | null;
  heightM?: number | null;
}

/**
 * Pre-fill the room list from rooms already on the inspection, so the
 * technician never types a room twice. Only an area is stored for these, so
 * each line carries the area ("Kitchen 15.1 m2"); the parser draws it square
 * and flags it, and the technician replaces it with length x width.
 */
export function roomListFromSeeds(seeds: RoomSeed[]): string {
  const seen = new Set<string>();
  const lines: string[] = [];
  for (const seed of seeds) {
    // A job room name is one room: separators the parser splits on
    // ("Unit 3, Bathroom") become a dash so the name stays whole.
    const name = seed.name
      ?.replace(/\s*[,;•\n\r]+\s*/g, " - ")
      .replace(/\s+/g, " ")
      .replace(/^[\s-]+|[\s-]+$/g, "")
      .trim();
    if (!name) continue;
    const key = name.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    const area =
      typeof seed.areaM2 === "number" && Number.isFinite(seed.areaM2) && seed.areaM2 > 0
        ? ` ${Number(seed.areaM2.toFixed(2))} m2`
        : "";
    const height =
      typeof seed.heightM === "number" && seed.heightM >= MIN_HEIGHT_M && seed.heightM <= MAX_HEIGHT_M
        ? ` h${seed.heightM}`
        : "";
    lines.push(`${name}${area}${height}`);
  }
  return lines.join("\n");
}
