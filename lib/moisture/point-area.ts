/**
 * Room names as stored. The draft save encodes an affected area's name every
 * time the form saves it, so "Kitchen & Dining" can be stored encoded more than
 * once. Used to name a new monitoring point after the job's own area, and to
 * show a spot under its area. Never used to group readings into spots: that is
 * spotKey (latest-monitoring-readings.ts), as the certificate does it.
 */
import { decodeSanitizedEntities } from "@/lib/sanitize";

/** A stored room name as a person would read it. */
export function plainRoomName(stored: string): string {
  const next = decodeSanitizedEntities(stored);
  // Each pass only shortens the text, so this ends.
  return next === stored ? stored.trim() : plainRoomName(next);
}

/** One form for every stored spelling of a room name. */
export function canonicalRoomName(stored: string): string {
  return plainRoomName(stored).toLowerCase();
}
