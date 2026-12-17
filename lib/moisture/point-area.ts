/**
 * Return-visit round: which affected area a permanent monitoring point is in.
 *
 * A point has no area ID of its own, so this is the one place that works it
 * out, for the write path and the client drying view alike.
 */
import { decodeSanitizedEntities } from "@/lib/sanitize";

/** A stored room name as a person would read it. */
export function plainRoomName(stored: string): string {
  // The draft save encodes an area's name every time the form saves it, so
  // "Kitchen & Dining" can be stored encoded more than once. Each pass only
  // shortens the text, so this ends.
  let name = stored;
  for (let next = decodeSanitizedEntities(name); next !== name; next = decodeSanitizedEntities(name)) {
    name = next;
  }
  return name.trim();
}

/** One form for every stored spelling of a room name. */
export function canonicalRoomName(stored: string): string {
  return plainRoomName(stored).toLowerCase();
}

export interface PointPlace {
  room: string;
  sketchRoomId?: string | null;
  sketchRoom?: { name: string } | null;
}

/**
 * Every area the point's drawn room or typed room names. Where the two name
 * different areas the point counts in both, so neither can look dry without
 * it. None means the point is unplaced: callers must not call any area dry.
 */
export function areaIdsOfPoint(
  point: PointPlace,
  areas: { id: string; roomZoneId: string }[],
): string[] {
  const names = new Set([canonicalRoomName(point.room)]);
  if (point.sketchRoom) names.add(canonicalRoomName(point.sketchRoom.name));
  return areas
    .filter(
      (area) =>
        (point.sketchRoomId != null && area.roomZoneId === point.sketchRoomId) ||
        names.has(canonicalRoomName(area.roomZoneId)),
    )
    .map((area) => area.id);
}
