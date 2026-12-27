/**
 * Daily Drying Monitoring Report. Each reading is judged against its drying
 * goal from lib/iicrc-dry-standards.ts (RA-8508): the job's reference reading
 * from unaffected like material, otherwise a starting guide value.
 *
 * GET  /api/inspections/[id]/monitoring-report
 *      Returns grouped daily log from all moisture readings for the inspection.
 *      Computed on-the-fly — no DB model required.
 *
 * POST /api/inspections/[id]/monitoring-report
 *      Body: { date: string (YYYY-MM-DD), notes: string }
 *      Returns the day's log enriched with the provided technician notes.
 */

import { NextRequest, NextResponse } from "next/server";
import { getServerSession } from "next-auth";
import { authOptions } from "@/lib/auth";
import { prisma } from "@/lib/prisma";
import {
  assertInspectionAssignedWrite,
  assertInspectionReadable,
} from "@/lib/auth/assert-tenancy";
import { apiError, fromException } from "@/lib/api-errors";

import {
  DRYING_GOAL_BASIS_SHORT,
  isProgressReading,
  pickReferenceReadings,
  readingGoalStatus,
  storedTargetFor,
  storedTargetsByMaterial,
} from "@/lib/iicrc-dry-standards";
import {
  DRYING_READING_ORDER,
  DRYING_READING_SELECT,
  REFERENCE_ON_OTHER_SCALE,
  evidenceVersion,
  judgeDrying,
  type DryingReading,
} from "@/lib/drying-goal/evidence";
import {
  dryingPoints,
  pointNames,
  withPointScales,
} from "@/lib/moisture/latest-monitoring-readings";
import { isMoistureContentUnit, meterScale, type MeterScale } from "@/lib/moisture/units";
import { resolveTimeZone, wallClockAt } from "@/lib/calendar/zoned-time";

/** The YYYY-MM-DD day of a reading where the business works. */
function toDateKey(date: Date, timeZone: string): string {
  const { year, month, day } = wallClockAt(date, timeZone);
  return [year, month, day].map((part) => String(part).padStart(2, "0")).join("-");
}

// ── Internal DB row type (matches Prisma select shape) ───────────────────────
type RawReading = DryingReading & { notes: string | null };

// ── Types ────────────────────────────────────────────────────────────────────

interface ReadingSnapshot {
  id: string;
  /** Names the monitored point, so charts never mix two points in one room. */
  point: string;
  location: string;
  surfaceType: string;
  moistureLevel: number;
  depth: string;
  /** The unit it is judged on: as recorded, else the point's one meter scale. */
  unit: string | null;
  target: number;
  aboveTarget: boolean;
  /** Its reference is on another meter scale, so it can't be compared yet. */
  otherScale: boolean;
  notes: string | null;
  recordedAt: string;
}

/** UNRESOLVED: nothing is above its goal, but a reading can't be compared yet. */
type DryingStatus = "PROGRESSING" | "PLATEAU" | "ACHIEVED" | "UNRESOLVED" | "NO_DATA";

/** Moisture on one meter scale. The scales are never averaged together. */
interface ScaleFigures {
  /** Null when the readings don't say which scale they are on. */
  scale: MeterScale | null;
  average: number;
  highest: number;
}

/** Humidity or temperature: recorded on the day, never judged as moisture. */
interface EnvironmentReading {
  id: string;
  location: string;
  value: number;
  unit: string | null;
}

interface DailyLog {
  date: string; // YYYY-MM-DD
  /** Moisture readings only. */
  readings: ReadingSnapshot[];
  environmentReadings: EnvironmentReading[];
  readingCount: number;
  /** One entry per meter scale read that day; empty without a moisture reading. */
  moisture: ScaleFigures[];
  aboveTargetCount: number;
  dryingStatus: DryingStatus;
  statusReason: string;
  technicianNotes?: string;
}

interface MonitoringReport {
  inspectionId: string;
  inspectionNumber: string;
  propertyAddress: string;
  technicianName: string | null;
  inspectionDate: string | null;
  iicrcReference: string;
  affectedAreas: Array<{
    roomZoneId: string;
    category: string | null;
    class: string | null;
    affectedSquareFootage: number;
  }>;
  totalDaysMonitored: number;
  /** The figures of the latest day with a moisture reading. */
  currentMoisture: ScaleFigures[];
  overallDryingStatus: DryingStatus;
  dailyLogs: DailyLog[];
  /**
   * Names the readings and goals shown here. The drying goal panel only offers
   * the sign-off while this is the version being signed for (RA-8804).
   */
  evidenceVersion: string;
  /** The job's reference readings by material (RA-8509), for the drying charts. */
  references: Record<string, number>;
}

// ── Shared computation ────────────────────────────────────────────────────────

const mean = (values: number[]) => values.reduce((sum, v) => sum + v, 0) / values.length;

/** Splits items by meter scale, WME first and unrecorded last. */
function byScale<T>(items: T[], unitOf: (item: T) => string | null) {
  return (["WME", "% MC", null] as const)
    .map((scale) => ({ scale, items: items.filter((item) => meterScale(unitOf(item)) === scale) }))
    .filter((group) => group.items.length > 0);
}

const scaleFigures = (readings: ReadingSnapshot[]): ScaleFigures[] =>
  byScale(readings, (r) => r.unit).map(({ scale, items }) => ({
    scale,
    average: parseFloat(mean(items.map((r) => r.moistureLevel)).toFixed(2)),
    highest: Math.max(...items.map((r) => r.moistureLevel)),
  }));

/** A point still above its goal: what it read that day, and on its days before. */
interface WetPoint {
  unit: string | null;
  level: number;
  /** Newest first, one per earlier day. A point is only ever read on one scale. */
  earlier: number[];
}

/**
 * How a day with readings above goal is going. Each point is compared with its
 * own last reading, never with another point's, and the scales are kept apart:
 * a change of meter is not drying. One scale standing still is enough to say so.
 */
function progressSince(wet: WetPoint[]): { dryingStatus: DryingStatus; statusReason: string } {
  const seenBefore = wet.filter((point) => point.earlier.length > 0);
  if (seenBefore.length === 0) {
    return {
      dryingStatus: "PROGRESSING",
      statusReason: "First readings of the points above goal, so there is nothing to compare them with yet",
    };
  }
  const changes = byScale(seenBefore, (point) => point.unit).map(({ scale, items }) => {
    const twice = items.filter((point) => point.earlier.length > 1);
    return {
      name: scale ?? "scale not recorded",
      fall: mean(items.map((point) => point.earlier[0] - point.level)),
      fallBefore:
        twice.length > 0 ? mean(twice.map((point) => point.earlier[1] - point.earlier[0])) : null,
    };
  });
  const stalled = changes.filter(
    ({ fall, fallBefore }) => fallBefore !== null && Math.abs(fall) < 0.5 && Math.abs(fallBefore) < 0.5,
  );
  const names = (list: typeof changes) => list.map((change) => change.name).join(", ");
  if (stalled.length > 0) {
    return {
      dryingStatus: "PLATEAU",
      statusReason: `No meaningful reduction over the last two visits (${names(stalled)}). Review the drying strategy.`,
    };
  }
  const notFalling = changes.filter(({ fall }) => fall <= 0);
  if (notFalling.length > 0) {
    return {
      dryingStatus: "PLATEAU",
      statusReason: `No reduction since the points above goal were last read (${names(notFalling)})`,
    };
  }
  const falls = changes.map(({ name, fall }) => `${fall.toFixed(2)} (${name})`).join(" and ");
  return {
    dryingStatus: "PROGRESSING",
    statusReason: `Points above goal have fallen by an average of ${falls} since they were last read`,
  };
}

async function buildReport(
  inspectionId: string,
  extraNotes?: { date: string; notes: string },
): Promise<MonitoringReport> {
  const inspection = await prisma.inspection.findUnique({
    where: { id: inspectionId },
    select: {
      id: true,
      inspectionNumber: true,
      propertyAddress: true,
      technicianName: true,
      inspectionDate: true,
      moistureReadings: {
        orderBy: DRYING_READING_ORDER,
        select: { ...DRYING_READING_SELECT, notes: true },
      },
      dryingGoalRecord: { select: { materialTargets: true } },
      user: { select: { organization: { select: { timezone: true } } } },
      affectedAreas: {
        select: {
          roomZoneId: true,
          category: true,
          class: true,
          affectedSquareFootage: true,
        },
      },
    },
  });

  if (!inspection) {
    throw new Error("Inspection not found");
  }

  // Group readings by date key
  // RA-8508: reference readings set the goal and invalidated readings are
  // retained for audit only; neither counts as drying progress.
  const allReadings: RawReading[] = inspection.moistureReadings;
  const references = pickReferenceReadings(allReadings);
  const materialTargets = inspection.dryingGoalRecord?.materialTargets;
  const storedTargets = storedTargetsByMaterial(materialTargets);
  // The same judgement as the sign-off, so the page can't call a job dry while
  // a room read on an earlier day is still wet.
  const judged = judgeDrying(allReadings, materialTargets);
  const names = pointNames(judged.evidence.rows);
  const timeZone = resolveTimeZone(inspection.user?.organization?.timezone);
  const byDate = new Map<string, RawReading[]>();
  const byTime = withPointScales(allReadings)
    .filter(isProgressReading)
    .sort((a, b) => a.recordedAt.getTime() - b.recordedAt.getTime());
  for (const r of byTime) {
    const key = toDateKey(new Date(r.recordedAt), timeZone);
    if (!byDate.has(key)) byDate.set(key, []);
    byDate.get(key)!.push(r);
  }

  const sortedDates = Array.from(byDate.keys()).sort();

  // The readings each point had on its earlier days, by the id of any reading.
  const pointOf = new Map(
    dryingPoints(judged.evidence.rows).flatMap((point) => point.map((r) => [r.id, point] as const)),
  );
  const wetPointsOn = (date: string, above: ReadingSnapshot[]): WetPoint[] => {
    const points = new Set(above.map((r) => pointOf.get(r.id)!));
    return [...points].map((point) => {
      const newestByDay = new Map<string, number>();
      for (const r of point) {
        const day = toDateKey(new Date(r.recordedAt), timeZone);
        if (day <= date && !newestByDay.has(day)) newestByDay.set(day, r.moistureLevel);
      }
      const [level, ...earlier] = newestByDay.values();
      return { unit: point[0].unit, level, earlier };
    });
  };

  // Build per-day logs
  const dailyLogs: DailyLog[] = sortedDates.map((date) => {
    const dayReadings = byDate.get(date)!.filter((r) => isMoistureContentUnit(r.unit));
    const environmentReadings = byDate
      .get(date)!
      .filter((r) => !isMoistureContentUnit(r.unit))
      .map(({ id, location, moistureLevel, unit }) => ({ id, location, value: moistureLevel, unit }));

    const snapshots: ReadingSnapshot[] = dayReadings.map((r: RawReading) => {
      const { goal } = readingGoalStatus(
        r,
        references,
        storedTargetFor(storedTargets, r.surfaceType),
      );
      return {
        id: r.id,
        point: names.get(r.id) ?? r.location,
        location: r.location,
        surfaceType: r.surfaceType,
        moistureLevel: r.moistureLevel,
        depth: r.depth,
        unit: r.unit,
        target: goal.target,
        aboveTarget: r.moistureLevel > goal.target,
        otherScale: goal.otherScale ?? false,
        notes: r.notes,
        recordedAt: r.recordedAt.toISOString(),
      };
    });

    const above = snapshots.filter((r) => r.aboveTarget);

    let dryingStatus: DryingStatus;
    let statusReason: string;
    if (snapshots.length === 0) {
      dryingStatus = "NO_DATA";
      statusReason = "No moisture readings on this day";
    } else if (above.length > 0) {
      ({ dryingStatus, statusReason } = progressSince(wetPointsOn(date, above)));
    } else if (snapshots.some((r) => r.otherScale)) {
      dryingStatus = "UNRESOLVED";
      statusReason = REFERENCE_ON_OTHER_SCALE;
    } else {
      dryingStatus = "ACHIEVED";
      statusReason = "All of this day's readings are at or below their drying goal";
    }

    const log: DailyLog = {
      date,
      readings: snapshots,
      environmentReadings,
      readingCount: snapshots.length,
      moisture: scaleFigures(snapshots),
      aboveTargetCount: above.length,
      dryingStatus,
      statusReason,
    };

    // Inject extra notes for requested date (POST endpoint)
    if (extraNotes && extraNotes.date === date) {
      log.technicianNotes = extraNotes.notes;
    }

    return log;
  });

  // Overall status looks at every point's latest reading. The latest day only
  // says how a job that is still wet is going.
  const latestDay = dailyLogs.filter((log) => log.readingCount > 0).at(-1);
  let overallDryingStatus: DryingStatus = "NO_DATA";
  if (judged.readings.length > 0) {
    if (judged.failing.length === 0) {
      overallDryingStatus = judged.otherScaleCount > 0 ? "UNRESOLVED" : "ACHIEVED";
    } else if (latestDay?.dryingStatus === "PLATEAU") overallDryingStatus = "PLATEAU";
    else overallDryingStatus = "PROGRESSING";
  }

  return {
    inspectionId: inspection.id,
    inspectionNumber: inspection.inspectionNumber,
    propertyAddress: inspection.propertyAddress,
    technicianName: inspection.technicianName,
    inspectionDate: inspection.inspectionDate?.toISOString() ?? null,
    // Field name kept for the page that reads it; the value names no standard.
    iicrcReference: DRYING_GOAL_BASIS_SHORT,
    affectedAreas: inspection.affectedAreas,
    totalDaysMonitored: dailyLogs.length,
    currentMoisture: latestDay?.moisture ?? [],
    overallDryingStatus,
    dailyLogs,
    evidenceVersion: evidenceVersion(judged),
    references,
  };
}

// ── Route handlers ────────────────────────────────────────────────────────────

interface RouteParams {
  params: Promise<{ id: string }>;
}

export async function GET(request: NextRequest, { params }: RouteParams) {
  try {
    const session = await getServerSession(authOptions);
    if (!session?.user?.id) {
      return apiError(request, {
        code: "UNAUTHORIZED",
        message: "Unauthorized",
        status: 401,
      });
    }

    const { id: inspectionId } = await params;

    // D-028 / D-023: the assigned technician reads back what they record.
    const tenancy = await assertInspectionReadable(session, inspectionId);
    if (!tenancy.ok) {
      return apiError(request, {
        code: "NOT_FOUND",
        message: "Inspection not found",
        status: 404,
      });
    }

    const report = await buildReport(inspectionId);
    return NextResponse.json({ report });
  } catch (error) {
    return fromException(request, error, {
      stage: "inspection-monitoring-report-get",
    });
  }
}

export async function POST(request: NextRequest, { params }: RouteParams) {
  try {
    const session = await getServerSession(authOptions);
    if (!session?.user?.id) {
      return apiError(request, {
        code: "UNAUTHORIZED",
        message: "Unauthorized",
        status: 401,
      });
    }

    const { id: inspectionId } = await params;

    // Verify ownership
    // D-028: the owner's reach, plus the technician assigned to the job.
    const tenancy = await assertInspectionAssignedWrite(session, inspectionId);
    if (!tenancy.ok) {
      return apiError(request, {
        code: "NOT_FOUND",
        message: "Inspection not found",
        status: 404,
      });
    }
    const ownership = await prisma.inspection.findFirst({
      where: tenancy.data.inspectionManyWhere,
      select: { id: true },
    });
    if (!ownership) {
      return apiError(request, {
        code: "NOT_FOUND",
        message: "Inspection not found",
        status: 404,
      });
    }

    const body: unknown = await request.json().catch(() => null);
    const { date, notes } = (body ?? {}) as { date?: unknown; notes?: unknown };

    if (typeof date !== "string" || typeof notes !== "string" || !date || !notes) {
      return apiError(request, {
        code: "VALIDATION",
        message: "Both 'date' (YYYY-MM-DD) and 'notes' are required",
        status: 400,
      });
    }

    const report = await buildReport(inspectionId, { date, notes });
    if (!report.dailyLogs.some((log) => log.date === date)) {
      return apiError(request, {
        code: "VALIDATION",
        message: "There are no readings on that date. Use a day in the log, as YYYY-MM-DD.",
        status: 400,
      });
    }
    return NextResponse.json({ report });
  } catch (error) {
    return fromException(request, error, {
      stage: "inspection-monitoring-report-post",
    });
  }
}
