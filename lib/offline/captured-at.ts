/**
 * When a reading taken without signal was really taken (RA-9362).
 *
 * The server stamps a reading as it arrives, so an old dry reading that waited
 * for signal could stand in front of a newer wet one. A queued reading instead
 * carries the time it was taken, already corrected to the server's clock by
 * lib/offline/device-clock.ts.
 */
export const TAKEN_AT_HEADER = "x-restoreassist-taken-at";

/** Two clocks closer than this are treated as agreeing. */
export const CLOCK_TOLERANCE_MS = 2 * 60 * 1000;

export type CapturedAt = { ok: true; at: Date | undefined } | { ok: false };

/**
 * `at` is undefined for a reading sent at once, which keeps the time it
 * arrived. A time that can't be right is refused, never swapped for the arrival
 * time: that would make an old reading look like the newest one.
 */
export function capturedAt(headers: Headers, now = Date.now()): CapturedAt {
  const sent = headers.get(TAKEN_AT_HEADER);
  if (sent === null) return { ok: true, at: undefined };
  const at = /^\d{1,14}$/.test(sent) ? Number(sent) : NaN;
  if (!(at > 0) || at > now + CLOCK_TOLERANCE_MS) return { ok: false };
  return { ok: true, at: new Date(Math.min(at, now)) };
}

export const TAKEN_AT_REFUSED =
  "The time this reading was taken can't be right. Check the time on this device.";
