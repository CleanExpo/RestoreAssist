/**
 * When a reading taken without signal was really taken.
 *
 * The server stamps a reading as it arrives. A reading that waited on the
 * device would then look newer than one taken after it, so an old dry reading
 * could stand in front of a newer wet one. The device says how long the
 * reading waited, not what time it was, so a wrong clock on the device can't
 * move it.
 */
export const HELD_FOR_HEADER = "x-restoreassist-held-ms";

/** Longer than any reading should wait; past this the figure isn't believed. */
const LONGEST_HOLD_MS = 90 * 24 * 60 * 60 * 1000;

/** The header for an entry queued at `queuedAt`; none when the time isn't usable. */
export function heldForHeader(queuedAt: string, now = Date.now()): Record<string, string> {
  const held = now - Date.parse(queuedAt);
  return held >= 0 ? { [HELD_FOR_HEADER]: String(Math.round(held)) } : {};
}

/** The time a posted reading was taken, or undefined when it was sent at once. */
export function capturedAt(headers: Headers, now = Date.now()): Date | undefined {
  const sent = headers.get(HELD_FOR_HEADER) ?? "";
  if (!/^\d{1,12}$/.test(sent)) return undefined;
  const held = Number(sent);
  return held > 0 && held <= LONGEST_HOLD_MS ? new Date(now - held) : undefined;
}
