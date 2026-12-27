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
  resolveDryingGoal,
  storedTargetFor,
  storedTargetsByMaterial,
} from "@/lib/iicrc-dry-standards";
import {
  DRYING_READING_ORDER,
  DRYING_READING_SELECT,
  evidenceVersion,
  judgeDrying,
  type DryingReading,
} from "@/lib/drying-goal/evidence";
import { pointNames } from "@/lib/moisture/latest-monitoring-readings";
import { isMoistureContentUnit } from "@/lib/moisture/units";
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
  /** Recorded unit; a reference applies only to a moisture-content reading. */
  unit: string | null;
  target: number;
  aboveTarget: boolean;
  notes: string | null;
  recordedAt: string;
}

type DryingStatus = "PROGRESSING" | "PLATEAU" | "ACHIEVED" | "NO_DATA";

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
  /** Null on a day with no moisture reading. */
  avgMoisture: number | null;
  maxMoisture: number | null;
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
  currentAvgMoisture: number | null;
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
  const byTime = allReadings
    .filter(isProgressReading)
    .sort((a, b) => a.recordedAt.getTime() - b.recordedAt.getTime());
  for (const r of byTime) {
    const key = toDateKey(new Date(r.recordedAt), timeZone);
    if (!byDate.has(key)) byDate.set(key, []);
    byDate.get(key)!.push(r);
  }

  const sortedDates = Array.from(byDate.keys()).sort();

  // Days are compared on moisture alone, so a humidity reading never moves the
  // average, and a day without a moisture reading is skipped.
  const moistureOn = (date: string) =>
    byDate.get(date)!.filter((r) => isMoistureContentUnit(r.unit));
  const moistureDates = sortedDates.filter((date) => moistureOn(date).length > 0);
  const averageOn = (date: string) => {
    const levels = moistureOn(date).map((r) => r.moistureLevel);
    return levels.reduce((sum, level) => sum + level, 0) / levels.length;
  };

  // Build per-day logs
  const dailyLogs: DailyLog[] = sortedDates.map((date) => {
    const dayReadings = moistureOn(date);
    const idx = moistureDates.indexOf(date);
    const environmentReadings = byDate
      .get(date)!
      .filter((r) => !isMoistureContentUnit(r.unit))
      .map(({ id, location, moistureLevel, unit }) => ({ id, location, value: moistureLevel, unit }));

    const snapshots: ReadingSnapshot[] = dayReadings.map((r: RawReading) => {
      const target = resolveDryingGoal(
        r.surfaceType,
        references,
        storedTargetFor(storedTargets, r.surfaceType),
        r.unit,
      ).target;
      return {
        id: r.id,
        point: names.get(r.id) ?? r.location,
        location: r.location,
        surfaceType: r.surfaceType,
        moistureLevel: r.moistureLevel,
        depth: r.depth,
        unit: r.unit,
        target,
        aboveTarget: r.moistureLevel > target,
        notes: r.notes,
        recordedAt: r.recordedAt.toISOString(),
      };
    });

    const avgMoisture =
      snapshots.length > 0 ? parseFloat(averageOn(date).toFixed(2)) : null;
    const maxMoisture =
      snapshots.length > 0 ? Math.max(...snapshots.map((r) => r.moistureLevel)) : null;
    const aboveTargetCount = snapshots.filter((r) => r.aboveTarget).length;

    // Determine drying status
    let dryingStatus: DryingStatus;
    let statusReason: string;

    if (avgMoisture === null) {
      dryingStatus = "NO_DATA";
      statusReason = "No moisture readings on this day";
    } else if (aboveTargetCount === 0) {
      dryingStatus = "ACHIEVED";
      statusReason =
        "All of this day's readings are at or below their drying goal";
    } else if (idx === 0) {
      // First day — no comparison baseline
      dryingStatus = "PROGRESSING";
      statusReason = "Baseline day — monitoring commenced";
    } else {
      // Compare avgMoisture to previous day(s)
      const prevAvg = averageOn(moistureDates[idx - 1]);

      // Check for plateau: no meaningful change for 2+ days
      let plateau = false;
      if (idx >= 2) {
        const dbpAvg = averageOn(moistureDates[idx - 2]);
        // Plateau = both today and yesterday within 0.5% of day before that
        plateau =
          Math.abs(avgMoisture - prevAvg) < 0.5 &&
          Math.abs(prevAvg - dbpAvg) < 0.5;
      }

      if (plateau) {
        dryingStatus = "PLATEAU";
        statusReason =
          "No meaningful reduction over 2+ days — review drying strategy";
      } else if (avgMoisture < prevAvg) {
        dryingStatus = "PROGRESSING";
        statusReason = `Average moisture reduced ${(prevAvg - avgMoisture).toFixed(2)}% from previous day`;
      } else {
        // Avg increased or same — flag as plateau if a single day
        dryingStatus = "PLATEAU";
        statusReason = "No moisture reduction from previous day";
      }
    }

    const log: DailyLog = {
      date,
      readings: snapshots,
      environmentReadings,
      readingCount: snapshots.length,
      avgMoisture,
      maxMoisture,
      aboveTargetCount,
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
  const latestDay = dailyLogs.filter((log) => log.avgMoisture !== null).at(-1);
  let overallDryingStatus: DryingStatus = "NO_DATA";
  if (judged.readings.length > 0) {
    if (judged.failing.length === 0) overallDryingStatus = "ACHIEVED";
    else if (latestDay?.dryingStatus === "PLATEAU") overallDryingStatus = "PLATEAU";
    else overallDryingStatus = "PROGRESSING";
  }

  const currentAvgMoisture = latestDay?.avgMoisture ?? null;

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
    currentAvgMoisture,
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
