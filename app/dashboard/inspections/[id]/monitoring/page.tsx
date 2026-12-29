"use client";

import { use, useCallback, useEffect, useState } from "react";
import { useRouter } from "next/navigation";
import {
  ArrowLeft,
  Loader2,
  TrendingDown,
  TrendingUp,
  Minus,
  CheckCircle2,
  AlertTriangle,
  FileText,
  Droplets,
  Calendar,
} from "lucide-react";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Badge } from "@/components/ui/badge";
import { apiErrorMessage } from "@/lib/api-error-message";
import { dryingDayNumber } from "@/lib/drying/day-number";
import { moistureText, readingText, type MeterScale } from "@/lib/moisture/units";
import { MeterPhotoCapture } from "@/components/inspection/MeterPhotoCapture";
import MoistureTrendChart from "@/components/inspection/MoistureTrendChart";
import DryingProgressChart from "@/components/inspection/DryingProgressChart";
import { useQueuedReadings } from "@/lib/offline/use-queued-readings";
import DryingGoalPanel from "@/components/inspection/DryingGoalPanel";

// ── Types (mirrors API response) ─────────────────────────────────────────────

type DryingStatus =
  | "ABOVE_GOAL"
  | "RISING"
  | "PROGRESSING"
  | "PLATEAU"
  | "ACHIEVED"
  | "UNRESOLVED"
  | "NO_DATA";

/** Moisture on one meter scale; the scales are never averaged together. */
interface ScaleFigures {
  scale: MeterScale | null;
  /** Some readings didn't name this scale; it was worked out. */
  assumed?: true;
  average: number;
  highest: number;
}

interface ReadingSnapshot {
  id: string;
  /** Names the monitored point; two points in one room have different names. */
  point?: string;
  location: string;
  surfaceType: string;
  moistureLevel: number;
  depth: string;
  unit?: string | null;
  unitAssumed?: true;
  unplaced?: true;
  scaleUnclear?: true;
  /** Null when there is nothing to hold the reading to yet. */
  target: number | null;
  aboveTarget: boolean;
  /** Why it can't be compared yet; null when it can. */
  notCompared?: string | null;
  notes: string | null;
  recordedAt: string;
}

interface DailyLog {
  date: string;
  readings: ReadingSnapshot[];
  /** Humidity and temperature, kept apart from moisture (RA-8804). */
  environmentReadings?: Array<{ id: string; location: string; value: number; unit: string | null }>;
  readingCount: number;
  moisture?: ScaleFigures[];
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
  startDate?: string | null;
  timeZone?: string;
  iicrcReference: string;
  affectedAreas: Array<{
    roomZoneId: string;
    category: string | null;
    class: string | null;
    affectedSquareFootage: number;
  }>;
  totalDaysMonitored: number;
  currentMoisture?: ScaleFigures[];
  overallDryingStatus: DryingStatus;
  overallStatusReason?: string | null;
  dailyLogs: DailyLog[];
  /** Names the readings shown; the sign-off is offered only for these. */
  evidenceVersion?: string;
  /** The job's reference readings by material (RA-8509); feeds both charts. */
  references?: Record<string, number>;
}

// ── Status helpers ────────────────────────────────────────────────────────────

function statusBadgeVariant(
  status: DryingStatus,
): "default" | "secondary" | "destructive" | "outline" {
  switch (status) {
    case "ACHIEVED":
      return "default";
    case "PROGRESSING":
      return "secondary";
    case "PLATEAU":
    case "RISING":
      return "destructive";
    case "ABOVE_GOAL":
      return "secondary";
    case "UNRESOLVED":
      return "outline";
    default:
      return "outline";
  }
}

/** "At goal" is not certified: only the sign-off says that. */
function statusLabel(status: DryingStatus, atGoal: string): string {
  switch (status) {
    case "ACHIEVED":
      return atGoal;
    case "PROGRESSING":
      return "Progressing";
    case "PLATEAU":
      return "Plateau";
    case "RISING":
      return "Getting wetter";
    case "ABOVE_GOAL":
      return "Still above goal";
    case "UNRESOLVED":
      return "Can't compare yet";
    default:
      return "No Data";
  }
}

function StatusIcon({ status }: { status: DryingStatus }) {
  switch (status) {
    case "ACHIEVED":
      return <CheckCircle2 size={14} className="text-success" />;
    case "PROGRESSING":
      return <TrendingDown size={14} className="text-brand-harbour-600" />;
    case "PLATEAU":
      return <Minus size={14} className="text-amber-600" />;
    case "RISING":
      return <TrendingUp size={14} className="text-destructive" />;
    case "ABOVE_GOAL":
    case "UNRESOLVED":
      return <AlertTriangle size={14} className="text-amber-600" />;
    default:
      return <TrendingUp size={14} className="text-brand-slate dark:text-neutral-400" />;
  }
}

function moistureColor(level: number, target: number): string {
  if (level <= target) return "text-success";
  if (level <= target * 1.5) return "text-amber-700 dark:text-amber-400";
  return "text-destructive";
}

/** One line per meter scale: "25% WME". Says so when no scale was recorded. */
function ScaleLines({
  figures = [],
  figure,
  className,
}: {
  figures?: ScaleFigures[];
  figure: "average" | "highest";
  className: string;
}) {
  if (figures.length === 0) return <p className={className}>—</p>;
  return figures.map((f) => (
    <p key={f.scale ?? "none"} className={className}>
      {moistureText(f[figure], f.scale, f.assumed)}
      {f.scale === null && (
        <span className="block text-xs font-normal text-neutral-600 dark:text-slate-400">
          meter scale not recorded
        </span>
      )}
    </p>
  ));
}

function formatDate(dateStr: string): string {
  return new Date(dateStr + "T00:00:00").toLocaleDateString("en-AU", {
    weekday: "short",
    day: "numeric",
    month: "short",
    year: "numeric",
  });
}

// ── Page component ────────────────────────────────────────────────────────────

export default function MonitoringPage({
  params,
}: {
  params: Promise<{ id: string }>;
}) {
  const { id } = use(params);
  const router = useRouter();

  const [report, setReport] = useState<MonitoringReport | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  // RA-8229: bumped when a meter photo is accepted, so the log reloads.
  const [reloadKey, setReloadKey] = useState(0);
  const reload = useCallback(() => setReloadKey((key) => key + 1), []);
  // Which reload the log on screen came from. An older one can't say how the
  // job stands now (RA-8804).
  const [loadedKey, setLoadedKey] = useState(-1);
  const queued = useQueuedReadings(id);

  useEffect(() => {
    // Only the newest request may change the log.
    let superseded = false;
    async function load() {
      try {
        const res = await fetch(`/api/inspections/${id}/monitoring-report`);
        if (superseded) return;
        if (!res.ok) {
          const data = await res.json().catch(() => ({}));
          if (superseded) return;
          setError(
            apiErrorMessage(data) ??
              "Failed to load monitoring report",
          );
          return;
        }
        const data = (await res.json()) as { report: MonitoringReport };
        if (superseded) return;
        setReport(data.report);
        setLoadedKey(reloadKey);
        setError(null);
      } catch {
        if (!superseded) setError("Network error — could not load report");
      } finally {
        if (!superseded) setLoading(false);
      }
    }
    void load();
    return () => {
      superseded = true;
    };
  }, [id, reloadKey]);

  if (loading) {
    return (
      <div className="flex items-center justify-center py-24">
        <Loader2 className="animate-spin text-brand-harbour-500" size={28} />
      </div>
    );
  }

  // A failed refresh keeps the daily log on screen, as history only. Nothing
  // drawn from it says how the job stands now.
  if (!report) {
    return (
      <div className="space-y-4 p-6">
        <button
          onClick={() => router.push(`/dashboard/inspections/${id}`)}
          className="flex items-center gap-2 text-sm text-neutral-500 hover:text-neutral-900 dark:hover:text-white transition-colors"
        >
          <ArrowLeft size={16} /> Back to Inspection
        </button>
        <div className="rounded-lg border border-destructive-subtle-foreground/30 bg-destructive-subtle p-6 text-destructive-subtle-foreground">
          <p role="alert">{error ?? "Report unavailable"}</p>
          <button
            type="button"
            // The spinner takes this button's place, so it can't be pressed twice.
            onClick={() => {
              setLoading(true);
              reload();
            }}
            className="mt-4 rounded-lg bg-brand-harbour-600 px-4 py-2 text-sm font-medium text-white transition-colors hover:bg-brand-harbour-700"
          >
            Try again
          </button>
        </div>
      </div>
    );
  }

  const hasReadings = report.dailyLogs.length > 0;
  const upToDate = loadedKey === reloadKey;
  // A reading still on this device could be a wet one, so nothing is called at
  // goal over the whole job until none is waiting.
  const waitingHere =
    upToDate && report.overallDryingStatus === "ACHIEVED" && queued.count !== 0;
  const statusKnown = upToDate && !waitingHere;
  const notUpToDate = error ? "Not known until the latest readings load." : "Checking the latest readings…";
  // RA-8590: the drying charts plot the same progress readings as the daily
  // log (reference and invalidated readings are already excluded by the API)
  // and draw the goal from the job's reference readings.
  // Each point is its own line, so a dry point can't stand in for a wet one.
  const chartReadings = report.dailyLogs.flatMap((log) =>
    log.readings.map((r) => ({ ...r, location: r.point ?? r.location, date: log.date })),
  );
  const references = report.references ?? {};

  return (
    <div className="space-y-6 p-6 max-w-9xl mx-auto">
      {/* ── Header ── */}
      <div className="flex items-start gap-4">
        <button
          onClick={() => router.push(`/dashboard/inspections/${id}`)}
          className="p-2 rounded-lg hover:bg-neutral-100 dark:hover:bg-slate-800 transition-colors mt-0.5"
        >
          <ArrowLeft size={20} />
        </button>
        <div className="flex-1">
          <div className="flex items-center gap-3 flex-wrap">
            <h1 className="text-xl font-bold text-neutral-900 dark:text-white">
              Daily Drying Monitoring Report
            </h1>
            <Badge
              variant="outline"
              className="text-xs font-mono border-brand-harbour-300 text-brand-harbour-700 dark:text-brand-harbour-400"
            >
              {report.iicrcReference}
            </Badge>
          </div>
          <p className="text-sm text-neutral-500 dark:text-slate-400 mt-1">
            {report.inspectionNumber} · {report.propertyAddress}
          </p>
          {report.technicianName && (
            <p className="text-xs text-brand-slate dark:text-slate-500 mt-0.5">
              Technician: {report.technicianName}
            </p>
          )}
        </div>
        {/* Export link — PDF rendering is future work; links to the report page */}
        <a
          href={`/api/inspections/${id}/report?format=pdf`}
          target="_blank"
          rel="noopener noreferrer"
          className="flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-medium border border-neutral-200 dark:border-slate-700 bg-white dark:bg-slate-800 hover:bg-neutral-50 dark:hover:bg-slate-700 text-neutral-700 dark:text-slate-200 transition-colors"
        >
          <FileText size={12} /> Export PDF
        </a>
      </div>

      {/* ── Summary cards ── */}
      <div className="grid grid-cols-1 sm:grid-cols-3 gap-4">
        <Card>
          <CardHeader className="pb-2">
            <CardTitle className="text-sm font-medium text-neutral-500 dark:text-slate-400 flex items-center gap-2">
              <Calendar size={14} /> Days Monitored
            </CardTitle>
          </CardHeader>
          <CardContent>
            <p className="text-3xl font-bold text-neutral-900 dark:text-white">
              {upToDate ? report.totalDaysMonitored : "—"}
            </p>
          </CardContent>
        </Card>

        <Card>
          <CardHeader className="pb-2">
            <CardTitle className="text-sm font-medium text-neutral-500 dark:text-slate-400 flex items-center gap-2">
              <Droplets size={14} /> Current Avg Moisture
            </CardTitle>
          </CardHeader>
          <CardContent>
            <ScaleLines
              figures={upToDate ? report.currentMoisture : []}
              figure="average"
              className="text-3xl font-bold text-neutral-900 dark:text-white"
            />
          </CardContent>
        </Card>

        <Card>
          <CardHeader className="pb-2">
            <CardTitle className="text-sm font-medium text-neutral-500 dark:text-slate-400 flex items-center gap-2">
              {statusKnown && <StatusIcon status={report.overallDryingStatus} />} Drying Status
            </CardTitle>
          </CardHeader>
          <CardContent>
            {statusKnown && (
              <Badge
                variant={statusBadgeVariant(report.overallDryingStatus)}
                className="text-sm px-3 py-1"
              >
                {statusLabel(report.overallDryingStatus, "All points at goal")}
              </Badge>
            )}
            {(!statusKnown || report.overallStatusReason) && (
              <p className="mt-2 text-xs text-neutral-600 dark:text-slate-400">
                {waitingHere
                  ? queued.count || queued.failed
                    ? "Not known. Some readings may still be on this device."
                    : "Checking the latest readings…"
                  : upToDate ? report.overallStatusReason : notUpToDate}
              </p>
            )}
          </CardContent>
        </Card>
      </div>

      {/* ── Photo-to-reading (RA-8229) ── */}
      {/* A photo of the moisture meter becomes a recorded reading on this job,
          confirmed by the technician before it is saved, right beside the
          drying log it feeds. */}
      <Card>
        <CardHeader className="pb-2">
          <CardTitle className="text-sm font-medium text-neutral-700 dark:text-slate-200">
            Add a reading from a meter photo
          </CardTitle>
        </CardHeader>
        <CardContent>
          <MeterPhotoCapture
            inspectionId={id}
            mode="moisture"
            onReadingAccepted={reload}
          />
        </CardContent>
      </Card>

      {/* ── Drying goal and sign-off (RA-8804) ── */}
      <DryingGoalPanel
        inspectionId={id}
        areas={report.affectedAreas ?? []}
        readingsVersion={reloadKey}
        shownVersion={report.evidenceVersion}
        onOutOfDate={reload}
      />

      {error && (
        <p role="alert" className="text-sm text-destructive">
          The latest readings could not be loaded. {error} The daily log below is from before, and may be
          missing readings.
        </p>
      )}

      {/* ── Empty state ── */}
      {!hasReadings && !error && (
        <Card>
          <CardContent className="flex flex-col items-center justify-center py-16 gap-3">
            <Droplets
              size={40}
              className="text-brand-slate dark:text-slate-600"
            />
            <p className="text-neutral-500 dark:text-slate-400 font-medium">
              No moisture readings yet
            </p>
            <p className="text-sm text-brand-slate dark:text-slate-500 text-center max-w-xs">
              Add moisture readings to this inspection to generate the daily
              drying log.
            </p>
            <button
              onClick={() => router.push(`/dashboard/inspections/${id}`)}
              className="mt-2 px-4 py-2 rounded-lg bg-brand-harbour-600 hover:bg-brand-harbour-700 text-white text-sm font-medium transition-colors"
            >
              Add Readings
            </button>
          </CardContent>
        </Card>
      )}

      {/* ── Drying charts (RA-8590) ── */}
      {hasReadings && upToDate && !error && queued.count !== 0 && (
        <p className="text-sm text-neutral-600 dark:text-slate-400">
          {queued.count || queued.failed
            ? "The charts are hidden because some readings may still be on this device."
            : "Checking the latest readings…"}
        </p>
      )}
      {hasReadings && upToDate && !error && queued.count === 0 && (
        <div className="grid grid-cols-1 xl:grid-cols-2 gap-4">
          <Card>
            <CardHeader className="pb-2">
              <CardTitle className="text-sm font-medium text-neutral-700 dark:text-slate-200">
                Moisture trend
              </CardTitle>
            </CardHeader>
            <CardContent>
              <MoistureTrendChart
                readings={chartReadings}
                references={references}
                timeZone={report.timeZone}
              />
            </CardContent>
          </Card>
          <Card>
            <CardHeader className="pb-2">
              <CardTitle className="text-sm font-medium text-neutral-700 dark:text-slate-200">
                Drying progress
              </CardTitle>
            </CardHeader>
            <CardContent>
              <DryingProgressChart
                readings={chartReadings}
                references={references}
                startDate={report.startDate ?? undefined}
              />
            </CardContent>
          </Card>
        </div>
      )}

      {/* ── Daily log timeline ── */}
      {hasReadings && (
        <div className="space-y-4">
          <h2 className="text-base font-semibold text-neutral-900 dark:text-white">
            Daily Log Timeline
          </h2>
          {[...report.dailyLogs].reverse().map((log) => {
            const dayNumber = dryingDayNumber(log.date, report.startDate ?? report.dailyLogs[0].date);
            return (
              <Card key={log.date} className="overflow-hidden">
                {/* Day header */}
                <CardHeader className="pb-3 border-b border-neutral-100 dark:border-slate-800">
                  <div className="flex items-center justify-between gap-3 flex-wrap">
                    <div className="flex items-center gap-3">
                      <span className="text-xs font-mono bg-neutral-100 dark:bg-slate-800 text-neutral-500 dark:text-slate-400 px-2 py-0.5 rounded">
                        Day {dayNumber}
                      </span>
                      <span className="font-semibold text-neutral-900 dark:text-white text-sm">
                        {formatDate(log.date)}
                      </span>
                    </div>
                    <div className="flex items-center gap-2 flex-wrap">
                      {upToDate && (
                        <Badge
                          variant={statusBadgeVariant(log.dryingStatus)}
                          className="text-xs"
                        >
                          {statusLabel(log.dryingStatus, "Day's readings at goal")}
                        </Badge>
                      )}
                      {log.aboveTargetCount > 0 && (
                        <span className="flex items-center gap-1 text-xs text-amber-700 dark:text-amber-400">
                          <AlertTriangle size={11} />
                          {log.aboveTargetCount} above target
                        </span>
                      )}
                    </div>
                  </div>
                  {/* Status reason */}
                  <p className="text-xs text-brand-slate dark:text-slate-500 mt-1">
                    {log.statusReason}
                  </p>
                </CardHeader>

                <CardContent className="pt-4 space-y-4">
                  {/* Quick stats row */}
                  <div className="grid grid-cols-3 gap-3 text-center">
                    <div>
                      <p className="text-xs text-brand-slate dark:text-slate-500 mb-1">
                        Average
                      </p>
                      <ScaleLines
                        figures={log.moisture}
                        figure="average"
                        className="text-lg font-bold text-neutral-900 dark:text-white"
                      />
                    </div>
                    <div>
                      <p className="text-xs text-brand-slate dark:text-slate-500 mb-1">
                        Highest
                      </p>
                      <ScaleLines
                        figures={log.moisture}
                        figure="highest"
                        className="text-lg font-bold text-neutral-900 dark:text-white"
                      />
                    </div>
                    <div>
                      <p className="text-xs text-brand-slate dark:text-slate-500 mb-1">
                        Readings
                      </p>
                      <p className="text-lg font-bold text-neutral-900 dark:text-white">
                        {log.readingCount}
                      </p>
                    </div>
                  </div>

                  {/* Readings table */}
                  <div className="overflow-x-auto rounded-lg border border-neutral-100 dark:border-slate-800">
                    <table className="w-full text-sm">
                      <thead>
                        <tr className="bg-neutral-50 dark:bg-slate-800/50">
                          <th className="text-left px-3 py-2 text-xs font-medium text-neutral-500 dark:text-slate-400">
                            Location
                          </th>
                          <th className="text-left px-3 py-2 text-xs font-medium text-neutral-500 dark:text-slate-400">
                            Material
                          </th>
                          <th className="text-right px-3 py-2 text-xs font-medium text-neutral-500 dark:text-slate-400">
                            Reading
                          </th>
                          <th className="text-right px-3 py-2 text-xs font-medium text-neutral-500 dark:text-slate-400">
                            Target
                          </th>
                          <th className="text-left px-3 py-2 text-xs font-medium text-neutral-500 dark:text-slate-400">
                            Status
                          </th>
                        </tr>
                      </thead>
                      <tbody className="divide-y divide-neutral-100 dark:divide-slate-800">
                        {log.readings.map((r) => (
                          <tr
                            key={r.id}
                            className={
                              r.aboveTarget
                                ? "bg-amber-50/40 dark:bg-amber-900/5"
                                : ""
                            }
                          >
                            <td className="px-3 py-2 text-neutral-900 dark:text-white font-medium">
                              {r.location}
                              {r.depth !== "Surface" && (
                                <span className="ml-1 text-xs text-brand-slate dark:text-neutral-400">
                                  ({r.depth})
                                </span>
                              )}
                            </td>
                            <td className="px-3 py-2 text-neutral-600 dark:text-slate-300 capitalize">
                              {r.surfaceType}
                            </td>
                            <td
                              className={`px-3 py-2 text-right font-mono font-semibold ${r.target === null ? "text-amber-700 dark:text-amber-400" : moistureColor(r.moistureLevel, r.target)}`}
                            >
                              {moistureText(r.moistureLevel, r.unit, r.unitAssumed)}
                            </td>
                            <td className="px-3 py-2 text-right font-mono text-brand-slate dark:text-slate-500">
                              {r.target === null ? "—" : moistureText(r.target, r.unit)}
                            </td>
                            <td className="px-3 py-2">
                              {r.aboveTarget ? (
                                <span className="flex items-center gap-1 text-amber-700 dark:text-amber-400 text-xs">
                                  <AlertTriangle size={11} /> Above target
                                </span>
                              ) : r.target === null ? (
                                <span className="flex items-center gap-1 text-amber-700 dark:text-amber-400 text-xs">
                                  <AlertTriangle size={11} /> {r.notCompared ?? "Needs a reference"}
                                </span>
                              ) : (
                                <span className="flex items-center gap-1 text-success text-xs">
                                  <CheckCircle2 size={11} /> At target
                                </span>
                              )}
                            </td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>

                  {(log.environmentReadings ?? []).length > 0 && (
                    <p className="text-xs text-neutral-600 dark:text-slate-300">
                      Also recorded, not moisture:{" "}
                      {log.environmentReadings!
                        .map((r) => `${r.location} ${readingText(r.value, r.unit)}`)
                        .join(", ")}
                    </p>
                  )}

                  {/* Technician notes */}
                  {log.technicianNotes && (
                    <div className="rounded-lg bg-info-subtle border border-blue-100 px-3 py-2 text-sm text-info-subtle-foreground">
                      <span className="font-medium">Notes: </span>
                      {log.technicianNotes}
                    </div>
                  )}
                </CardContent>
              </Card>
            );
          })}
        </div>
      )}
    </div>
  );
}
