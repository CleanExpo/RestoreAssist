/**
 * RA-7610 — join a MoistureReading to a drawn SketchRoom.
 *
 * A reading with sketchRoomId is the source of truth. Free-text `location`
 * remains the fallback (whole room phrase, case-insensitive)
 * when the FK is null — readings taken before the plan existed, or in a
 * space that is not on the plan.
 *
 * AffectedArea has no sketchRoomId in this change, so a linked reading
 * matches an area only when the SketchRoom name exactly matches roomZoneId.
 */

export interface ReadingRoomJoinInput {
  location: string;
  sketchRoomId?: string | null;
  sketchRoom?: { id?: string; name: string } | null;
  isBaseline?: boolean | null;
}

export interface AreaRoomJoinInput {
  roomZoneId: string;
}

export interface HeatmapRoom {
  id: string;
  name: string;
}

/**
 * One spelling for a place: "Master-Bedroom" and "Master  Bedroom" are the
 * Master Bedroom. A long dash, or one with spaces round it, still sets a spot apart.
 */
const plain = (text: string): string =>
  text.trim().replace(/(?<=[\p{L}\p{N}])[-\u2010-\u2013\u2212_](?=[\p{L}\p{N}])/gu, " ").replace(/\s+/g, " ");

/** Whole room phrase within a free-text location; avoids Bedroom 3/30 overlap. */
function roomPhraseIndex(location: string, roomName: string): number {
  const text = plain(location).toLowerCase();
  const phrase = plain(roomName).toLowerCase();
  if (!phrase) return -1;
  let index = text.indexOf(phrase);
  while (index >= 0) {
    const before = text[index - 1];
    const after = text[index + phrase.length];
    if ((!before || !/[\p{L}\p{N}]/u.test(before)) &&
        (!after || !/[\p{L}\p{N}]/u.test(after))) return index;
    index = text.indexOf(phrase, index + 1);
  }
  return -1;
}

/** Whether a place names a room at all, however its words are joined. */
export function namesRoom(location: string, roomName: string): boolean {
  const flat = (text: string) => text.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, " ").trim();
  const name = flat(roomName);
  return name !== "" && ` ${flat(location)} `.includes(` ${name} `);
}

/** A number or named suffix makes the location a more specific room than the
 * matched prefix: "Bedroom 2" is not the generic "Bedroom" area. */
function hasSpecificRoomSuffix(location: string, roomName: string, index: number): boolean {
  const suffix = plain(location).slice(index + plain(roomName).length);
  const namedSuffix = /^\s*—\s*(\S.*)$/u.exec(suffix)?.[1];
  if (namedSuffix) {
    // The meter form uses "Master bedroom — east wall" for a point within the
    // room. A named space such as "Living Room — Rear Lounge" stays distinct.
    return !/^(?:(?:north|south|east|west)(?:ern)?|north[- ]?east|north[- ]?west|south[- ]?east|south[- ]?west)\s+wall\b/iu.test(namedSuffix);
  }
  // A room number is a complete integer token. "Kitchen 1.2m" and
  // "Kitchen 1 m" describe a measurement, not another Kitchen.
  const number = /^\s+(\d+)(?=$|\s|—|[.,;:](?=\s|$))/u.exec(suffix);
  if (!number) return false;
  const afterNumber = suffix.slice(number[0].length);
  return !/^\s+(?:mm|cm|km|m|ft|feet|metres?|meters?)\b/iu.test(afterNumber);
}

/** A numeric room label must not stop halfway through a decimal distance. */
function hasMeasurementContinuation(location: string, roomName: string, index: number): boolean {
  if (!/\d$/u.test(plain(roomName))) return false;
  const suffix = plain(location).slice(index + plain(roomName).length);
  return /^[.,]\d/u.test(suffix) ||
    /^\s+(?:mm|cm|km|m|ft|feet|metres?|meters?)\b/iu.test(suffix);
}

/** Free-text fallback for readings without a drawn-room link (RA-7607). */
export function locationMatchesRoomName(
  location: string,
  roomName: string,
): boolean {
  const index = roomPhraseIndex(location, roomName);
  return index >= 0 &&
    !hasSpecificRoomSuffix(location, roomName, index) &&
    !hasMeasurementContinuation(location, roomName, index);
}

export function readingMatchesArea(
  reading: ReadingRoomJoinInput,
  area: AreaRoomJoinInput,
): boolean {
  if (reading.isBaseline) return false;
  if (reading.sketchRoomId) {
    // The room link decides. Free-text location must not also pull a linked
    // reading into a second room's area.
    if (area.roomZoneId === reading.sketchRoomId) return true;
    const roomName = reading.sketchRoom?.name;
    return Boolean(
      roomName && plain(roomName).toLowerCase() === plain(area.roomZoneId).toLowerCase(),
    );
  }
  return locationMatchesRoomName(reading.location, area.roomZoneId);
}

/**
 * The one area a reading belongs to. "Master Bedroom" also holds the word
 * "Bedroom", so an area named exactly wins, then the one whose name says more
 * than every other match. `null`: it belongs to none of them. When two areas
 * could each be the one, all of them come back and nobody may guess.
 */
export function areaOfReading<A extends AreaRoomJoinInput>(
  reading: ReadingRoomJoinInput,
  areas: readonly A[],
): { area: A } | { couldBe: A[] } | null {
  const matches = areas.filter((area) => readingMatchesArea(reading, area));
  if (matches.length === 0) return null;
  const tidy = (text: string) => plain(text).toLowerCase();
  const exact = reading.sketchRoomId
    ? matches.filter((area) => area.roomZoneId === reading.sketchRoomId)
    : matches.filter((area) => tidy(area.roomZoneId) === tidy(reading.location));
  const best =
    exact.length > 0
      ? exact
      : matches.filter((area) =>
          matches.every(
            (other) => other === area || roomPhraseIndex(area.roomZoneId, other.roomZoneId) >= 0,
          ),
        );
  if (best.length !== 1) return { couldBe: matches };
  const others =
    exact.length > 0 || reading.sketchRoomId ? [] : alsoNamed(reading.location, best[0], areas);
  return others.length > 0 ? { couldBe: [best[0], ...others] } : { area: best[0] };
}

/**
 * Other areas the same words could mean: "Kitchen 2 m from door" when there is a
 * Kitchen 2, or "Master Bedroom / Bedroom", which names both.
 */
function alsoNamed<A extends AreaRoomJoinInput>(location: string, area: A, areas: readonly A[]): A[] {
  const label = plain(area.roomZoneId);
  const numbered = measuredAreaName(location, label);
  let rest = plain(location);
  for (let at = roomPhraseIndex(rest, label); at >= 0; at = roomPhraseIndex(rest, label)) {
    rest = plain(`${rest.slice(0, at)} / ${rest.slice(at + label.length)}`);
  }
  return areas.filter(
    (other) =>
      other !== area &&
      (plain(other.roomZoneId).toLowerCase() === numbered ||
        locationMatchesRoomName(rest, other.roomZoneId) ||
        namesRoom(rest, other.roomZoneId) ||
        // "Master - Bedroom wall" is the Master Bedroom, not only the Bedroom.
        (namesRoom(location, other.roomZoneId) && !namesRoom(area.roomZoneId, other.roomZoneId))),
  );
}

/** "Kitchen 2 m from door" can also be read as the area "kitchen 2". */
function measuredAreaName(location: string, label: string): string | null {
  const index = roomPhraseIndex(location, label);
  const suffix = index >= 0 ? plain(location).slice(index + label.length) : "";
  const number = /^\s+(\d+)\s+(?:mm|cm|km|m|ft|feet|metres?|meters?)\b/iu.exec(suffix)?.[1];
  return number ? `${label} ${number}`.toLowerCase() : null;
}

/**
 * For a reading that belongs to no area: the ones its place still names, such
 * as "Kitchen" for "Kitchen — floor". It may well be there, so nothing may be
 * claimed about those areas without it.
 */
export function areasHintedAt<A extends AreaRoomJoinInput>(
  reading: ReadingRoomJoinInput,
  areas: readonly A[],
): A[] {
  const place = (reading.sketchRoomId && reading.sketchRoom?.name) || reading.location;
  return areas.filter(
    (area) =>
      roomPhraseIndex(place, area.roomZoneId) >= 0 ||
      unlinkedReadingsAreaAmbiguity([{ location: place }], [area]),
  );
}

/**
 * A linked reading must resolve to exactly one affected area. Zero matches
 * omits it from scope; multiple legacy rows with the same name count it more
 * than once. Unlinked readings remain inspection-wide, and a draft without
 * affected areas is handled by the existing submission gate.
 */
export function linkedReadingAreaMismatch(
  reading: ReadingRoomJoinInput,
  areas: AreaRoomJoinInput[],
): boolean {
  return Boolean(
    reading.sketchRoomId &&
    !reading.isBaseline &&
    areas.length > 0 &&
    areas.filter((area) => readingMatchesArea(reading, area)).length !== 1,
  );
}

/** Distinct drawn rooms must not collapse into one affected-area label. */
export function linkedReadingsAreaConflict(
  readings: ReadingRoomJoinInput[],
  areas: AreaRoomJoinInput[],
): boolean {
  if (areas.length === 0) return false;
  const roomByArea = new Map<number, string>();
  for (const reading of readings) {
    if (!reading.sketchRoomId || reading.isBaseline) continue;
    if (linkedReadingAreaMismatch(reading, areas)) return true;
    const areaIndex = areas.findIndex((area) => readingMatchesArea(reading, area));
    const previousRoomId = roomByArea.get(areaIndex);
    if (previousRoomId && previousRoomId !== reading.sketchRoomId) return true;
    roomByArea.set(areaIndex, reading.sketchRoomId);
  }
  return false;
}

/** Flag a location that hints at a renamed/numbered area but joins to none. */
export function unlinkedReadingsAreaAmbiguity(
  readings: ReadingRoomJoinInput[],
  areas: AreaRoomJoinInput[],
): boolean {
  return readings.some((reading) => {
    if (reading.sketchRoomId || reading.isBaseline) return false;
    const matches = areas.filter((area) => readingMatchesArea(reading, area));
    if (matches.length > 1) return true;
    if (matches.length === 1) {
      const label = plain(matches[0].roomZoneId);
      const numbered = measuredAreaName(reading.location, label);
      // "Kitchen 1 m" can mean a distance in Kitchen or a point in Kitchen 1.
      // If both labels exist, ask for a clear location instead of guessing.
      return Boolean(numbered && areas.some((area) =>
        plain(area.roomZoneId).toLowerCase() === numbered,
      ));
    }
    return areas.some((area) => {
      const label = plain(area.roomZoneId);
      const exactIndex = roomPhraseIndex(reading.location, label);
      if (exactIndex >= 0 && (
        hasSpecificRoomSuffix(reading.location, label, exactIndex) ||
        hasMeasurementContinuation(reading.location, label, exactIndex)
      )) {
        return true;
      }
      const separator = label.indexOf(" — ");
      const numbered = label.match(/^(.+?) (\d+)$/);
      const aliases = separator >= 0
        ? [label.slice(0, separator), label.slice(separator + 3)]
        : numbered ? [numbered[1]] : [];
      return aliases.some((alias) => {
        const index = roomPhraseIndex(reading.location, alias);
        if (index < 0) return false;
        const after = plain(reading.location).slice(index + alias.length).trimStart();
        // "Bedroom 3 North Wall" must not hint at an unrelated Bedroom 4.
        return !/^\d/.test(after);
      });
    });
  });
}

export function heatmapReadingsForRoom<T extends ReadingRoomJoinInput>(
  readings: T[],
  room: HeatmapRoom,
): T[] {
  return readings.filter((reading) => {
    if (reading.sketchRoomId) return reading.sketchRoomId === room.id;
    return locationMatchesRoomName(reading.location, room.name);
  });
}

export function dryingLocationForReading(
  reading: ReadingRoomJoinInput,
): string | null {
  if (reading.sketchRoomId && reading.sketchRoom?.name) {
    return reading.sketchRoom.name;
  }
  return reading.location ?? null;
}
