/**
 * Return-visit round — the rules for monitoring points on a visit, in one place.
 *
 * A monitoring point (MoisturePoint) is a fixed place on the job measured on
 * every visit until it is dry or its material is removed. On each visit,
 * every point that was still being measured needs either a reading taken on
 * that visit or one of three reasons. Submit visit is refused until it has.
 *
 * Pure: no database. Callers load the rows and pass them in.
 */

export const POINT_OUTCOME_VALUES = ["NO_ACCESS", "MATERIAL_REMOVED", "DRY_STOPPED"] as const;
export type PointOutcome = (typeof POINT_OUTCOME_VALUES)[number];

export const POINT_OUTCOME_LABEL: Record<PointOutcome, string> = {
  NO_ACCESS: "No access today",
  MATERIAL_REMOVED: "Material removed",
  DRY_STOPPED: "Dry, monitoring stopped",
};

/** The point status an outcome leaves behind. NO_ACCESS keeps it measured. */
export const STATUS_AFTER_OUTCOME: Record<PointOutcome, "ACTIVE" | "REMOVED" | "STOPPED"> = {
  NO_ACCESS: "ACTIVE",
  MATERIAL_REMOVED: "REMOVED",
  DRY_STOPPED: "STOPPED",
};

export function isPointOutcome(v: unknown): v is PointOutcome {
  return typeof v === "string" && (POINT_OUTCOME_VALUES as readonly string[]).includes(v);
}

export interface PointForRound {
  id: string;
  room: string;
  position: string | null;
  status: "ACTIVE" | "REMOVED" | "STOPPED";
  /** The visit that removed or stopped the point; null while ACTIVE. */
  closedInVisitId: string | null;
}

/** How a point is named on screen and in a refusal: "Hallway · north wall". */
export function pointLabel(p: Pick<PointForRound, "room" | "position">): string {
  return p.position?.trim() ? `${p.room} · ${p.position.trim()}` : p.room;
}

/**
 * The points a visit must account for: those still measured, plus those this
 * visit itself removed or stopped (they were measured when it started).
 */
export function pointsDueOnVisit<P extends PointForRound>(points: P[], visitId: string): P[] {
  return points.filter((p) => p.status === "ACTIVE" || p.closedInVisitId === visitId);
}

/**
 * The points measured on visit number `visitNumber`, for any visit, past or
 * current: added on or before it, and not closed on an earlier one. A point a
 * later visit added is not shown on an earlier visit's round.
 */
export function pointsOnVisitNumber<
  P extends PointForRound & {
    createdInVisit: { visitNumber: number } | null;
    closedInVisit: { visitNumber: number } | null;
  },
>(points: P[], visitNumber: number): P[] {
  return points.filter((p) => {
    if (p.createdInVisit && p.createdInVisit.visitNumber > visitNumber) return false;
    if (p.status === "ACTIVE") return true;
    return p.closedInVisit !== null && p.closedInVisit.visitNumber >= visitNumber;
  });
}

/**
 * A point's status as it stood on a given visit: a point removed or stopped
 * on visit 3 was still ACTIVE on visits 1 and 2. On the closing visit itself,
 * and after, it shows its closed status.
 */
export function statusOnVisitNumber(
  p: { status: string; closedInVisit: { visitNumber: number } | null },
  visitNumber: number,
): string {
  if (p.status !== "ACTIVE" && p.closedInVisit && p.closedInVisit.visitNumber > visitNumber) {
    return "ACTIVE";
  }
  return p.status;
}

export type RoundMissingItem = { field: `point:${string}`; label: string };

/**
 * Which due points still lack a reading or a reason on this visit.
 * `readPointIds`: points with a reading (not invalidated) taken on this visit.
 * `outcomePointIds`: points with a reason recorded on this visit.
 */
export function evaluateVisitRound(
  points: PointForRound[],
  visitId: string,
  readPointIds: ReadonlySet<string>,
  outcomePointIds: ReadonlySet<string>,
): RoundMissingItem[] {
  return pointsDueOnVisit(points, visitId)
    .filter((p) => !readPointIds.has(p.id) && !outcomePointIds.has(p.id))
    .map((p) => ({ field: `point:${p.id}` as const, label: `${pointLabel(p)}: reading or reason` }));
}

/** Moisture level as stored on MoistureReading: a number from 0 to 100. */
export function parseMoistureLevel(v: unknown): number | null {
  return typeof v === "number" && Number.isFinite(v) && v >= 0 && v <= 100 ? v : null;
}

const text = (v: unknown, max: number): string | null => {
  if (typeof v !== "string") return null;
  const t = v.trim().slice(0, max).trim();
  return t.length ? t : null;
};

export interface NewPoint {
  room: string;
  position: string | null;
  material: string;
  dryTarget: number | null;
  sketchRoomId: string | null;
  /** Optional first reading, taken now on this visit. */
  moistureLevel: number | null;
}

export type NewPointParse = { ok: true; data: NewPoint } | { ok: false; error: string };

export function parseNewPoint(body: unknown): NewPointParse {
  const b = (body ?? {}) as Record<string, unknown>;
  const room = text(b.room, 120);
  if (!room) return { ok: false, error: "Room is required" };
  const material = text(b.material, 100);
  if (!material) return { ok: false, error: "Material is required" };
  let dryTarget: number | null = null;
  if (b.dryTarget !== undefined && b.dryTarget !== null) {
    dryTarget = parseMoistureLevel(b.dryTarget);
    if (dryTarget === null) return { ok: false, error: "Dry target must be a number from 0 to 100" };
  }
  let moistureLevel: number | null = null;
  if (b.moistureLevel !== undefined && b.moistureLevel !== null) {
    moistureLevel = parseMoistureLevel(b.moistureLevel);
    if (moistureLevel === null) return { ok: false, error: "Moisture level must be a number from 0 to 100" };
  }
  return {
    ok: true,
    data: {
      room,
      position: text(b.position, 200),
      material,
      dryTarget,
      sketchRoomId: text(b.sketchRoomId, 64),
      moistureLevel,
    },
  };
}
