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

import { DRYING_GOAL_BASIS_SHORT, canCompare, goalText } from "@/lib/iicrc-dry-standards";
import {
  DRYING_READING_ORDER,
  DRYING_READING_SELECT,
  REFERENCE_NEEDED_FOR_MATERIAL,
  REFERENCE_ON_OTHER_SCALE,
  evidenceVersion,
  judgeDrying,
  type DryingReading,
} from "@/lib/drying-goal/evidence";
import { judgeReadings, type JudgedReading } from "@/lib/moisture/judged-readings";
import { pointNames } from "@/lib/moisture/latest-monitoring-readings";
import { meterScale, type MeterScale } from "@/lib/moisture/units";
import { resolveTimeZone, wallClockAt } from "@/lib/calendar/zoned-time";

/** The YYYY-MM-DD day of a reading where the business works. */
function toDateKey(date: Date, timeZone: string): string {
  const { year, month, day } = wallClockAt(date, timeZone);
  return [year, month, day].map((part) => String(part).padStart(2, "0")).join("-");
}

// ── Internal DB row type (matches Prisma select shape) ───────────────────────
type RawReading = DryingReading & { notes: string | null };
type Judged = JudgedReading<RawReading>;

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
  /** The scale was worked out from the point's other readings. */
  unitAssumed?: true;
  /** Null when there is nothing to hold the reading to yet. */
  target: number | null;
  aboveTarget: boolean;
  /** Why it can't be compared yet, in plain words; null when it can. */
  notCompared: string | null;
  notes: string | null;
  recordedAt: string;
}

/**
 * ABOVE_GOAL: still wet, with nothing earlier to compare with. RISING: a point
 * above its goal got wetter. UNRESOLVED: nothing is above its goal, but a
 * reading can't be compared yet.
 */
type DryingStatus = "ABOVE_GOAL" | "RISING" | "PROGRESSING" | "PLATEAU" | "ACHIEVED" | "UNRESOLVED" | "NO_DATA";

/** Moisture on one meter scale. The scales are never averaged together. */
interface ScaleFigures {
  /** Null when the readings don't say which scale they are on. */
  scale: MeterScale | null;
  /** Some of the readings didn't name this scale; it was worked out. */
  assumed?: true;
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
  /** YYYY-MM-DD where the business works: Day 1 of the drying record. */
  startDate: string | null;
  /** Where the business works; every date here is a date there. */
  timeZone: string;
  iicrcReference: string;
  affectedAreas: Array<{
    roomZoneId: string;
    category: string | null;
    class: string | null;
    affectedSquareFootage: number;
  }>;
  totalDaysMonitored: number;
  /** Every point's latest reading, whichever day it was taken on. */
  currentMoisture: ScaleFigures[];
  overallDryingStatus: DryingStatus;
  overallStatusReason: string | null;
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

const scaleFigures = (
  readings: Array<Pick<ReadingSnapshot, "unit" | "unitAssumed" | "moistureLevel">>,
): ScaleFigures[] =>
  byScale(readings, (r) => r.unit).map(({ scale, items }) => ({
    scale,
    ...(items.some((r) => r.unitAssumed) && { assumed: true as const }),
    average: parseFloat(mean(items.map((r) => r.moistureLevel)).toFixed(2)),
    highest: Math.max(...items.map((r) => r.moistureLevel)),
  }));

/** A point still above its goal: what it read that day, and on its days before. */
interface WetPoint {
  name: string;
  unit: string | null;
  level: number;
  /** Newest first, one per earlier day. A point is only ever read on one scale. */
  earlier: number[];
}

/** Percentage points. Less than this between two visits is within a meter's own variation. */
const MEANINGFUL_CHANGE = 0.5;

/**
 * How a day with readings above goal is going. Each point is compared with its
 * own last reading, never with another point's, and the scales are kept apart:
 * a change of meter is not drying. One point getting wetter, or one scale
 * standing still, is enough to say so: a good average must not hide it.
 */
function progressSince(wet: WetPoint[]): { dryingStatus: DryingStatus; statusReason: string } {
  const seenBefore = wet.filter((point) => point.earlier.length > 0);
  if (seenBefore.length === 0) {
    return {
      dryingStatus: "ABOVE_GOAL",
      statusReason: "First readings of the points above goal, so there is nothing to compare them with yet",
    };
  }
  const wetter = seenBefore.filter(
    (point) => point.level - point.earlier[0] >= MEANINGFUL_CHANGE,
  );
  if (wetter.length > 0) {
    return {
      dryingStatus: "RISING",
      statusReason: `Wetter than when last read: ${wetter.map((point) => point.name).join("; ")}. Review the drying strategy.`,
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
    ({ fall, fallBefore }) => fallBefore !== null && Math.abs(fall) < MEANINGFUL_CHANGE && Math.abs(fallBefore) < MEANINGFUL_CHANGE,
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

  const allReadings: RawReading[] = inspection.moistureReadings;
  const materialTargets = inspection.dryingGoalRecord?.materialTargets;
  // The same judgement as the sign-off, so the page can't call a job dry while
  // a room read on an earlier day is still wet.
  const judged = judgeDrying(allReadings, materialTargets);
  const { readings: judgedReadings, points, references } = judgeReadings(
    allReadings,
    materialTargets,
  );
  const names = pointNames(judged.evidence.rows);
  const timeZone = resolveTimeZone(inspection.user?.organization?.timezone);
  // Each reading's day is asked for once per day of the log, so work it out once.
  const days = new Map(allReadings.map((r) => [r.id, toDateKey(r.recordedAt, timeZone)]));
  const dayOf = ({ row }: Judged) => days.get(row.id)!;

  const snapshotOf = ({ row, goal, status }: Judged): ReadingSnapshot => ({
    id: row.id,
    point: names.get(row.id) ?? row.location,
    location: row.location,
    surfaceType: row.surfaceType,
    moistureLevel: row.moistureLevel,
    depth: row.depth,
    unit: row.unit,
    ...(row.unitAssumed && { unitAssumed: true as const }),
    target: canCompare(goal!) ? goal!.target : null,
    aboveTarget: status === "wet" || status === "drying",
    notCompared: canCompare(goal!) ? null : goalText(goal!, row.unit),
    notes: row.notes,
    recordedAt: row.recordedAt.toISOString(),
  });

  /** How the given points stood at the end of a day, each by its last reading. */
  const standingOn = (
    date: string,
    of: Judged[][],
    allAtGoal: string,
  ): Pick<DailyLog, "aboveTargetCount" | "dryingStatus" | "statusReason"> => {
    const standing = of.map((point) => point.filter((r) => dayOf(r) <= date));
    const wet = standing.filter(([last]) => last.status === "wet" || last.status === "drying");
    if (wet.length > 0) {
      const wetPoints = wet.map((point): WetPoint => {
        const lastByDay = new Map<string, number>();
        for (const r of point) {
          if (!lastByDay.has(dayOf(r))) lastByDay.set(dayOf(r), r.row.moistureLevel);
        }
        const [level, ...earlier] = lastByDay.values();
        const { row } = point[0];
        return { name: names.get(row.id) ?? row.location, unit: row.unit, level, earlier };
      });
      return { aboveTargetCount: wet.length, ...progressSince(wetPoints) };
    }
    const unresolved = standing.flatMap(([last]) => (last.status === "unresolved" ? last.goal! : []));
    if (unresolved.length === 0) {
      return { aboveTargetCount: 0, dryingStatus: "ACHIEVED", statusReason: allAtGoal };
    }
    return {
      aboveTargetCount: 0,
      dryingStatus: "UNRESOLVED",
      statusReason: [
        unresolved.some((goal) => goal.otherScale) && REFERENCE_ON_OTHER_SCALE,
        unresolved.some((goal) => goal.noGuide) && REFERENCE_NEEDED_FOR_MATERIAL,
      ]
        .filter(Boolean)
        .join(" "),
    };
  };

  // RA-8508: reference readings set the goal and invalidated readings are
  // retained for audit only; neither counts as drying progress.
  const byDate = new Map<string, Judged[]>();
  const byTime = judgedReadings
    .filter((r) => r.role === "moisture" || (r.role === "environment" && !r.row.isBaseline))
    .sort((a, b) => a.row.recordedAt.getTime() - b.row.recordedAt.getTime());
  for (const r of byTime) byDate.set(dayOf(r), [...(byDate.get(dayOf(r)) ?? []), r]);

  // Build per-day logs
  const dailyLogs: DailyLog[] = [...byDate.keys()].sort().map((date) => {
    const day = byDate.get(date)!;
    const snapshots = day.filter((r) => r.role === "moisture").map(snapshotOf);
    const readToday = points.filter((point) => point.some((r) => dayOf(r) === date));

    const log: DailyLog = {
      date,
      readings: snapshots,
      environmentReadings: day
        .filter((r) => r.role === "environment")
        .map(({ row }) => ({
          id: row.id,
          location: row.location,
          value: row.moistureLevel,
          unit: row.unit,
        })),
      readingCount: snapshots.length,
      moisture: scaleFigures(snapshots),
      ...(snapshots.length === 0
        ? {
            aboveTargetCount: 0,
            dryingStatus: "NO_DATA",
            statusReason: "No moisture readings on this day",
          }
        : standingOn(
            date,
            readToday,
            "Every point read this day finished at or below its drying goal",
          )),
    };

    // Inject extra notes for requested date (POST endpoint)
    if (extraNotes && extraNotes.date === date) {
      log.technicianNotes = extraNotes.notes;
    }

    return log;
  });

  // How the job stands now looks at every point's latest reading, whichever
  // day it was taken on: the latest visit may have covered one dry room.
  const latestDate = dailyLogs.at(-1)?.date;
  const overall =
    latestDate && points.length > 0
      ? standingOn(latestDate, points, "Every point is at or below its drying goal")
      : null;

  return {
    inspectionId: inspection.id,
    inspectionNumber: inspection.inspectionNumber,
    propertyAddress: inspection.propertyAddress,
    technicianName: inspection.technicianName,
    inspectionDate: inspection.inspectionDate?.toISOString() ?? null,
    startDate:
      [
        ...(inspection.inspectionDate ? [toDateKey(inspection.inspectionDate, timeZone)] : []),
        ...dailyLogs.slice(0, 1).map((log) => log.date),
      ].sort()[0] ?? null,
    timeZone,
    // Field name kept for the page that reads it; the value names no standard.
    iicrcReference: DRYING_GOAL_BASIS_SHORT,
    affectedAreas: inspection.affectedAreas,
    totalDaysMonitored: dailyLogs.length,
    currentMoisture: scaleFigures(points.map(([{ row }]) => row)),
    overallDryingStatus: overall?.dryingStatus ?? "NO_DATA",
    overallStatusReason: overall?.statusReason ?? null,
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

    if (typeof date !== "string" || typeof notes !== "string" || !date || !notes.trim()) {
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
