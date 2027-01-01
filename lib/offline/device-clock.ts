/**
 * How far this device's clock is from the server's (RA-9362).
 *
 * Each account check measures it. A reading keeps the last figure known when it
 * was taken; if the figure is different when the reading is sent, the clock was
 * changed in between and only the person who took the reading can say when that
 * was. A clock that is wrong by a steady amount is corrected silently.
 *
 * Not detected: a clock put forward AND back again between two checks, when the
 * reading is sent later than the false time.
 */
import { CLOCK_TOLERANCE_MS, TAKEN_AT_HEADER } from "./captured-at";

const ANCHOR_KEY = "restoreassist-clock-anchor";
/** A slower answer can't place the server's time closely enough. */
const SLOWEST_CHECK_MS = 20 * 1000;

interface Anchor {
  /** Server time minus device time. */
  offsetMs: number;
  /** The server answered at some point in the round trip, so it can be this far out. */
  errorMs: number;
  /** Device time of the measurement. */
  measuredAt: number;
}

export interface CaptureMoment {
  /** ISO, by this device's clock. */
  takenAt: string;
  /** Absent when the clock could not be vouched for. */
  clockOffsetMs?: number;
}

/** From the latest account check only: null when it gave no usable time. */
let latest: (Anchor & { elapsedAt: number }) | null = null;
/** Kept in memory too, for a browser that refuses storage. */
let anchor: Anchor | null = null;

export function noteServerTime(serverTime: unknown, sentAt: number, receivedAt = Date.now()): void {
  latest = null;
  const took = receivedAt - sentAt;
  if (typeof serverTime !== "number" || !Number.isFinite(serverTime)) return;
  if (took < 0 || took > SLOWEST_CHECK_MS) return;
  const offsetMs = Math.round(serverTime - (sentAt + took / 2));
  const errorMs = Math.ceil(took / 2);
  // A slow answer that fits a closer one from before adds nothing to it.
  const before = lastAnchor();
  const closer =
    before !== null && before.errorMs < errorMs && Math.abs(before.offsetMs - offsetMs) <= errorMs;
  anchor = {
    ...(closer ? { offsetMs: before.offsetMs, errorMs: before.errorMs } : { offsetMs, errorMs }),
    measuredAt: receivedAt,
  };
  latest = { ...anchor, elapsedAt: performance.now() };
  try {
    localStorage.setItem(ANCHOR_KEY, JSON.stringify(anchor));
  } catch {
    /* storage can be disabled */
  }
}

function lastAnchor(): Anchor | null {
  try {
    const stored = JSON.parse(localStorage.getItem(ANCHOR_KEY) ?? "null");
    if ([stored?.offsetMs, stored?.errorMs, stored?.measuredAt].every(Number.isFinite)) return stored;
  } catch {
    /* fall through */
  }
  return anchor;
}

/** Call when the person presses Save, before anything is awaited. */
export function captureMoment(): CaptureMoment {
  const now = Date.now();
  const known = lastAnchor();
  // Earlier than the last check means the clock has been put back since.
  const trusted = known !== null && now >= known.measuredAt - CLOCK_TOLERANCE_MS;
  return {
    takenAt: new Date(now).toISOString(),
    ...(trusted ? { clockOffsetMs: known.offsetMs } : {}),
  };
}

/** How far the clock is from the server's now, or undefined when it isn't known. */
export function clockOffsetNow(): number | undefined {
  return latest?.offsetMs;
}

/** The clock changed, or was never checked: the person has to say. */
export class ReadingTimeUncertainError extends Error {}
/** The server gave no usable time, so the clock can't be compared yet. */
export class ServerTimeUnavailableError extends Error {}

/**
 * The server time a reading was taken. Call straight after an account check.
 * `confirmed` means the person has said the time shown to them is right.
 */
export function takenAtOnServer(
  moment: { takenAt: string; clockOffsetMs?: number },
  confirmed: boolean,
): number {
  if (!latest) throw new ServerTimeUnavailableError("The server gave no time to compare with");
  const serverNow = Date.now() + latest.offsetMs;
  const agrees =
    moment.clockOffsetMs !== undefined &&
    // Counting what a slow check could have hidden.
    Math.abs(moment.clockOffsetMs - latest.offsetMs) + latest.errorMs <= CLOCK_TOLERANCE_MS;
  const at = Date.parse(moment.takenAt) + (confirmed ? 0 : (moment.clockOffsetMs ?? 0));
  if ((!confirmed && !agrees) || !(at > 0) || at > serverNow + CLOCK_TOLERANCE_MS) {
    throw new ReadingTimeUncertainError("The time this reading was taken needs checking");
  }
  return Math.min(at, serverNow);
}

/**
 * For a reading sent as soon as it is saved: weak signal can hold the request
 * for minutes, and a newer reading may arrive first. Sends no time, so the
 * server uses the arrival, unless this page measured the clock and it has kept
 * step with the page's own timer since.
 */
export function takenAtHeader(moment: CaptureMoment): Record<string, string> {
  if (!latest || moment.clockOffsetMs === undefined) return {};
  if (Math.abs(moment.clockOffsetMs - latest.offsetMs) > CLOCK_TOLERANCE_MS) return {};
  const byClock = Date.now() - latest.measuredAt;
  const byTimer = performance.now() - latest.elapsedAt;
  if (Math.abs(byClock - byTimer) > CLOCK_TOLERANCE_MS) return {};
  return { [TAKEN_AT_HEADER]: String(Date.parse(moment.takenAt) + latest.offsetMs) };
}
