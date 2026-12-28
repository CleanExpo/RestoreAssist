/**
 * RA-8804: when a monitored point should reach its goal.
 *
 * Works from the point's own goal and scale (its reference reading, the job's
 * stored goal, or the guide), so a forecast is never made against a goal the
 * sign-off doesn't use.
 */
import { computeTargetCurve } from "@/lib/drying/target-curve";
import type { JudgedReading } from "@/lib/moisture/judged-readings";
import type { MoistureReadingRow } from "@/lib/moisture/latest-monitoring-readings";

const MS_PER_DAY = 86_400_000;

/** Drying is read daily; a missed day or two is not a sign of trouble. */
const READ_AGAIN_WITHIN_DAYS = 3;

export interface DryingConditions {
  category: string;
  waterClass: string;
  roomVolumeM3: number;
  dehumidifierCapacityLpd: number;
}

export interface PointForecast {
  /**
   * Moisture above where the model expected the point to be when it was last
   * read. A point nobody has read for a while is compared with today instead:
   * nothing shows that it is still drying.
   */
  behindBy: number;
  /** When it should reach its goal, or null when no honest date can be given. */
  dryOn: Date | null;
}

const takenAt = (row: MoistureReadingRow) =>
  new Date(row.recordedAt ?? row.createdAt ?? NaN).getTime();

/**
 * `point` is one point's judged readings, newest first. Null when the newest
 * reading can't be compared with a goal, or carries no time.
 */
export function forecastPoint<T extends MoistureReadingRow>(
  point: ReadonlyArray<JudgedReading<T>>,
  conditions: DryingConditions,
  now: Date,
): PointForecast | null {
  const newest = point[0];
  const oldest = point[point.length - 1];
  if (!newest?.goal || !newest.status || newest.status === "unresolved") return null;
  const newestAt = takenAt(newest.row);
  const oldestAt = takenAt(oldest.row);
  if (!Number.isFinite(newestAt) || !Number.isFinite(oldestAt)) return null;

  const curveFrom = (initialMC: number) =>
    computeTargetCurve({
      ...conditions,
      initialMC,
      materialType: newest.row.surfaceType,
      goalMC: newest.goal!.target,
    });

  const seenAt =
    now.getTime() - newestAt > READ_AGAIN_WITHIN_DAYS * MS_PER_DAY ? now.getTime() : newestAt;
  const planned = curveFrom(oldest.row.moistureLevel).daily;
  const day = Math.min(
    Math.max(0, Math.floor((seenAt - oldestAt) / MS_PER_DAY)),
    planned.length - 1,
  );

  // From the newest reading, so a point that fell behind gets a later date.
  const { completionDay } = curveFrom(newest.row.moistureLevel);
  const dryOn =
    completionDay === null ? null : new Date(newestAt + completionDay * MS_PER_DAY);
  return {
    behindBy: newest.row.moistureLevel - planned[day].targetMC,
    // A date already gone means nobody has checked: only a new reading can say.
    dryOn: dryOn && dryOn > now ? dryOn : null,
  };
}
