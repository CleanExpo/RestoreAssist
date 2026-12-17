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
 * The points a visit must account for: those still measured, those this visit
 * itself removed or stopped (they were measured when it started), and those an
 * earlier visit stopped that are now above their goal (`aboveGoal`).
 */
export function pointsDueOnVisit<P extends PointForRound>(
  points: P[],
  visitId: string,
  aboveGoal: ReadonlySet<string> = new Set(),
): P[] {
  return points.filter((p) => p.status === "ACTIVE" || p.closedInVisitId === visitId || aboveGoal.has(p.id));
}

/** The points an earlier visit stopped: due again only if now above their goal. */
export function stoppedEarlier(points: PointForRound[], visitId: string): string[] {
  return points.filter((p) => p.status === "STOPPED" && p.closedInVisitId !== visitId).map((p) => p.id);
}

/**
 * A submitted visit's round, from what that visit recorded. Submit was refused
 * until every due point had a reading or a reason, so those points are exactly
 * the ones it measured. Each shows the status that visit left it in. A point's
 * current status is not used: it says nothing about an earlier visit once the
 * point has been closed or reopened since.
 */
export function roundOnSubmittedVisit<P extends PointForRound>(
  points: P[],
  readPointIds: ReadonlySet<string>,
  outcomes: ReadonlyMap<string, PointOutcome>,
): P[] {
  return points
    .filter((p) => readPointIds.has(p.id) || outcomes.has(p.id))
    .map((p) => {
      const outcome = outcomes.get(p.id);
      return { ...p, status: outcome ? STATUS_AFTER_OUTCOME[outcome] : "ACTIVE" };
    });
}

export type RoundMissingItem = { field: `point:${string}`; label: string };

/**
 * Which due points still lack a reading or a reason on this visit.
 * `readPointIds`: points with a reading (not invalidated) taken on this visit.
 * `outcomePointIds`: points with a reason recorded on this visit.
 * `aboveGoal`: stopped points that no longer meet their goal. One this visit
 * marked dry is not accounted for until it is read again or undone.
 */
export function evaluateVisitRound(
  points: PointForRound[],
  visitId: string,
  readPointIds: ReadonlySet<string>,
  outcomePointIds: ReadonlySet<string>,
  aboveGoal: ReadonlySet<string> = new Set(),
): RoundMissingItem[] {
  return pointsDueOnVisit(points, visitId, aboveGoal)
    .map((p) => {
      const staleDry = p.closedInVisitId === visitId && aboveGoal.has(p.id);
      if (!staleDry && (readPointIds.has(p.id) || outcomePointIds.has(p.id))) return null;
      const needs = staleDry ? "marked dry but now above its drying goal" : "reading or reason";
      return { field: `point:${p.id}` as const, label: `${pointLabel(p)}: ${needs}` };
    })
    .filter((item) => item !== null);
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
      sketchRoomId: text(b.sketchRoomId, 64),
      moistureLevel,
    },
  };
}
