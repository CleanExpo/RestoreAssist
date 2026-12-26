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
  materialKey,
  pickReferenceReadings,
  readingGoalStatus,
  storedTargetsByMaterial,
  type ReadingStatus,
} from "@/lib/iicrc-dry-standards";
import { assessDryingGroups } from "@/lib/moisture/latest-monitoring-readings";

/** Format a Date to a YYYY-MM-DD string in local time */
function toDateKey(date: Date): string {
  return date.toISOString().substring(0, 10);
}

// ── Internal DB row type (matches Prisma select shape) ───────────────────────
interface RawReading {
  id: string;
  location: string;
  surfaceType: string;
  moistureLevel: number;
  depth: string;
  notes: string | null;
  isBaseline: boolean;
  unit: string | null;
  invalidatedAt: Date | null;
  recordedAt: Date;
}

// ── Types ────────────────────────────────────────────────────────────────────

interface ReadingSnapshot {
  id: string;
  location: string;
  surfaceType: string;
  moistureLevel: number;
  depth: string;
  /** Recorded unit; a reference applies only to a moisture-content reading. */
  unit: string | null;
  /** RA-9240: false for humidity, temperature or an unknown unit. */
  assessed: boolean;
  /** Null when the reading was not assessed: it has no moisture target. */
  target: number | null;
  aboveTarget: boolean;
  notes: string | null;
  recordedAt: string;
}

type DryingStatus =
  | "PROGRESSING"
  | "PLATEAU"
  | "ACHIEVED"
  /** Nothing is known to be wet, but a material could not be assessed. */
  | "NOT_ASSESSED"
  /** No moisture reading to judge. */
  | "NO_DATA";

interface DailyLog {
  date: string; // YYYY-MM-DD
  readings: ReadingSnapshot[];
  /** Moisture readings: the ones the figures below are worked out from. */
  readingCount: number;
  /** Readings shown but left out of every figure. */
  notAssessedCount: number;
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
  /** The job's reference readings by material (RA-8509), for the drying charts. */
  references: Record<string, number>;
}

// ── Shared computation ────────────────────────────────────────────────────────

/** The status the materials settle on their own. Null while any is still wet. */
function settledStatus(statuses: ReadingStatus[]): "ACHIEVED" | "NOT_ASSESSED" | null {
  if (statuses.some((s) => s === "wet" || s === "drying")) return null;
  return statuses.includes("not-assessed") ? "NOT_ASSESSED" : "ACHIEVED";
}

function dayStatus(
  statuses: ReadingStatus[],
  average: number | null,
  aboveTargetCount: number,
  earlierAverages: number[],
): { dryingStatus: DryingStatus; statusReason: string } {
  if (average === null) {
    return {
      dryingStatus: "NO_DATA",
      statusReason: "No moisture reading was taken on this day",
    };
  }
  const settled = settledStatus(statuses);
  if (settled === "ACHIEVED") {
    return {
      dryingStatus: settled,
      statusReason: "Every material's standing reading is at or below its drying goal",
    };
  }
  if (settled === "NOT_ASSESSED") {
    return {
      dryingStatus: settled,
      statusReason:
        "At least one material has a reading that cannot be assessed, so drying is not confirmed",
    };
  }
  if (aboveTargetCount === 0) {
    return {
      dryingStatus: "PROGRESSING",
      statusReason:
        "This day's readings are at their goal, but an earlier wet reading has not been fully re-read",
    };
  }
  const [beforePrevious, previous] = [earlierAverages.at(-2), earlierAverages.at(-1)];
  if (previous === undefined) {
    // First measured day — no comparison baseline
    return {
      dryingStatus: "PROGRESSING",
      statusReason: "Baseline day — monitoring commenced",
    };
  }
  // Plateau = both this day and the one before within 0.5% of the day before that
  if (
    beforePrevious !== undefined &&
    Math.abs(average - previous) < 0.5 &&
    Math.abs(previous - beforePrevious) < 0.5
  ) {
    return {
      dryingStatus: "PLATEAU",
      statusReason: "No meaningful reduction over 2+ days — review drying strategy",
    };
  }
  if (average < previous) {
    return {
      dryingStatus: "PROGRESSING",
      statusReason: `Average moisture reduced ${(previous - average).toFixed(2)}% from previous day`,
    };
  }
  return {
    dryingStatus: "PLATEAU",
    statusReason: "No moisture reduction from previous day",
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
        orderBy: { recordedAt: "asc" },
        select: {
          id: true,
          location: true,
          surfaceType: true,
          moistureLevel: true,
          depth: true,
          notes: true,
          isBaseline: true,
          unit: true,
          invalidatedAt: true,
          recordedAt: true,
        },
      },
      dryingGoalRecord: { select: { materialTargets: true } },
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
  const allReadings = inspection.moistureReadings as RawReading[];
  const references = pickReferenceReadings(allReadings);
  const storedTargets = inspection.dryingGoalRecord?.materialTargets as
    | Record<string, number>
    | null
    | undefined;
  const stored = storedTargetsByMaterial(storedTargets);
  const progress = allReadings.filter(isProgressReading);
  const byDate = new Map<string, RawReading[]>();
  for (const r of progress) {
    const key = toDateKey(new Date(r.recordedAt));
    if (!byDate.has(key)) byDate.set(key, []);
    byDate.get(key)!.push(r);
  }

  const sortedDates = Array.from(byDate.keys()).sort();
  /** Averages of the earlier days that had a moisture reading, oldest first. */
  const earlierAverages: number[] = [];

  // Build per-day logs
  const dailyLogs: DailyLog[] = sortedDates.map((date) => {
    const snapshots: ReadingSnapshot[] = byDate.get(date)!.map((r) => {
      const { goal, status } = readingGoalStatus(
        r,
        references,
        stored[materialKey(r.surfaceType)],
      );
      return {
        id: r.id,
        location: r.location,
        surfaceType: r.surfaceType,
        moistureLevel: r.moistureLevel,
        depth: r.depth,
        unit: r.unit,
        assessed: goal !== null,
        target: goal?.target ?? null,
        aboveTarget: goal !== null && status !== "dry",
        notes: r.notes,
        recordedAt: r.recordedAt.toISOString(),
      };
    });

    // RA-9240: only moisture readings count towards a figure or a status.
    const levels = snapshots.filter((r) => r.assessed).map((r) => r.moistureLevel);
    const average =
      levels.length > 0 ? levels.reduce((sum, level) => sum + level, 0) / levels.length : null;
    const aboveTargetCount = snapshots.filter((r) => r.aboveTarget).length;

    // Where every material stood at the end of this day, not this day alone: a
    // wet reading nobody has replaced still counts.
    const standing = assessDryingGroups(
      progress.filter((r) => toDateKey(new Date(r.recordedAt)) <= date),
      references,
      storedTargets,
    );
    const { dryingStatus, statusReason } = dayStatus(
      standing.map((group) => group.status),
      average,
      aboveTargetCount,
      earlierAverages,
    );
    if (average !== null) earlierAverages.push(average);

    const log: DailyLog = {
      date,
      readings: snapshots,
      readingCount: levels.length,
      notAssessedCount: snapshots.length - levels.length,
      avgMoisture: average === null ? null : parseFloat(average.toFixed(2)),
      maxMoisture: levels.length > 0 ? Math.max(...levels) : null,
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

  // Overall status: the same standing rule across every visit. Only the pace of
  // drying (progressing or plateau) comes from the last day that was measured.
  const measuredDays = dailyLogs.filter((log) => log.avgMoisture !== null);
  const lastMeasured = measuredDays.at(-1);
  const finalStatuses = assessDryingGroups(progress, references, storedTargets).map(
    (group) => group.status,
  );
  const overallDryingStatus: DryingStatus = !lastMeasured
    ? "NO_DATA"
    : (settledStatus(finalStatuses) ?? lastMeasured.dryingStatus);

  const currentAvgMoisture = lastMeasured?.avgMoisture ?? null;

  return {
    inspectionId: inspection.id,
    inspectionNumber: inspection.inspectionNumber,
    propertyAddress: inspection.propertyAddress,
    technicianName: inspection.technicianName,
    inspectionDate: inspection.inspectionDate?.toISOString() ?? null,
    // Field name kept for the page that reads it; the value names no standard.
    iicrcReference: DRYING_GOAL_BASIS_SHORT,
    affectedAreas: inspection.affectedAreas,
    totalDaysMonitored: measuredDays.length,
    currentAvgMoisture,
    overallDryingStatus,
    dailyLogs,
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

    const body = (await request.json().catch(() => ({}))) as {
      date?: string;
      notes?: string;
    };
    const { date, notes } = body;

    if (!date || !notes) {
      return apiError(request, {
        code: "VALIDATION",
        message: "Both 'date' (YYYY-MM-DD) and 'notes' are required",
        status: 400,
      });
    }

    const report = await buildReport(inspectionId, { date, notes });
    return NextResponse.json({ report });
  } catch (error) {
    return fromException(request, error, {
      stage: "inspection-monitoring-report-post",
    });
  }
}
