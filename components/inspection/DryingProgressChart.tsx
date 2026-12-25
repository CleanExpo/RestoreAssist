"use client";

/**
 * DryingProgressChart
 *
 * Plots moisture readings as a multi-day drying curve per location/material.
 * X-axis: Day 1, Day 2, Day 3 … (relative to first reading per location)
 * Y-axis: Moisture level (%)
 * Goal line: the job's reference reading, one line per material on the chart
 * that has one (RA-8509). Only when there is none, the starting guide value for
 * the most common material (not a standard, RA-8508).
 *
 * Each location-material pair becomes its own series.
 * Lines are coloured:
 *   green  — at or below its goal (reference, else guide)
 *   amber  — above its goal but not in the wet band
 *   red    — in the wet band
 * judged on the reading that stands under the shared rule (RA-9240), which is
 * not always the newest one. Humidity and temperature are never plotted.
 *
 * Tooltip shows exact reading, day label, meter type (if available).
 */

import {
  Line,
  XAxis,
  YAxis,
  CartesianGrid,
  Tooltip,
  Legend,
  ReferenceLine,
  ResponsiveContainer,
  Area,
  ComposedChart,
} from "recharts";
import {
  CheckCircle2,
  AlertTriangle,
  TrendingDown,
  Droplets,
  Calendar,
} from "lucide-react";
import { cn } from "@/lib/utils";
import {
  CHART_CHROME,
  CHART_NEUTRAL,
  CHART_STATUS,
  seriesColour,
} from "@/lib/charts/palette";
import {
  chartReadingGoal,
  chartReferenceLines,
  getDryStandard,
  STATUS_COLORS,
  MOISTURE_GUIDE_LABEL,
  NOT_ASSESSED_LABEL,
  type ChartReadingGoal,
} from "@/lib/iicrc-dry-standards";
import { chartGroups, plottableReadings, type ChartGroup } from "@/lib/charts/standing-readings";
import { readingWithUnit } from "@/lib/moisture/units";
import {
  computeTargetCurve,
  type TargetCurveResult,
} from "@/lib/drying/target-curve";

// ── Types ────────────────────────────────────────────────────────

export interface DryingMoistureReading {
  id: string;
  location: string;
  surfaceType: string; // matches material keys in MOISTURE_GUIDE_VALUES
  moistureLevel: number;
  depth: string;
  recordedAt: string;
  meterType?: string;
  /** Recorded unit; a reference applies only to a moisture-content reading. */
  unit?: string | null;
  target?: number | null;
}

interface DryingProgressChartProps {
  readings: DryingMoistureReading[];
  /** The job's reference readings: `pickReferenceReadings(...)` (RA-8509). */
  references?: Record<string, number>;
  inspectionStartDate?: string;
  className?: string;
  /**
   * Optional target-curve parameters. When provided, a dashed target curve
   * is overlaid and a projected completion badge is shown.
   * Drying-rate model; its end point is the guide value, not a standard.
   */
  targetCurveParams?: {
    materialType: string;
    category: string;
    waterClass: string;
    roomVolumeM3: number;
    dehumidifierCapacityLpd: number;
  };
}

// ── Helpers ───────────────────────────────────────────────────────


/** Build a series key from location + surfaceType */
function seriesKey(location: string, surfaceType: string) {
  return `${location} (${surfaceType})`;
}

/** Map surfaceType string → guide material key */
function toMaterial(surfaceType: string): string {
  const s = surfaceType.toLowerCase();
  if (s.includes("timber") || s.includes("hardwood") || s.includes("wood"))
    return "timber";
  if (s.includes("softwood") || s.includes("pine")) return "softwood";
  if (
    s.includes("plasterboard") ||
    s.includes("drywall") ||
    s.includes("gypsum")
  )
    return "plasterboard";
  if (s.includes("concrete") || s.includes("masonry") || s.includes("slab"))
    return "concrete";
  if (s.includes("carpet")) return "carpet";
  if (s.includes("vinyl") || s.includes("lvt") || s.includes("lvp"))
    return "vinyl";
  if (
    s.includes("particleboard") ||
    s.includes("mdf") ||
    s.includes("chipboard")
  )
    return "particleboard";
  if (s.includes("brick") || s.includes("render")) return "brick";
  if (
    s.includes("insulation") ||
    s.includes("batts") ||
    s.includes("fibreglass")
  )
    return "insulation";
  return "other";
}

/** Goal for a reading: its reference when one exists, else its guide row. */
function goalFor(
  r: Pick<DryingMoistureReading, "surfaceType" | "moistureLevel" | "unit" | "target">,
  references: Record<string, number>,
): ChartReadingGoal {
  return chartReadingGoal(r, references, toMaterial(r.surfaceType));
}

/** Day label relative to a start date */
function _dayLabel(recordedAt: string, startMs: number): string {
  const day =
    Math.floor((new Date(recordedAt).getTime() - startMs) / 86_400_000) + 1;
  return `Day ${day}`;
}

interface SeriesPoint {
  day: string;
  dayNum: number;
  [key: string]: number | string;
}

function buildChartData(readings: DryingMoistureReading[], startMs: number) {
  // Group readings into day buckets per series
  const dayMap: Record<string, SeriesPoint> = {};
  const seriesSet = new Set<string>();

  // Sort chronologically
  const sorted = [...readings].sort(
    (a, b) =>
      new Date(a.recordedAt).getTime() - new Date(b.recordedAt).getTime(),
  );

  for (const r of sorted) {
    const dayNum =
      Math.floor((new Date(r.recordedAt).getTime() - startMs) / 86_400_000) + 1;
    const day = `Day ${dayNum}`;
    const key = seriesKey(r.location, r.surfaceType);

    if (!dayMap[day]) {
      dayMap[day] = { day, dayNum };
    }

    // Several readings of one series in a day: the wettest stands (RA-9240)
    dayMap[day][key] = Math.max(r.moistureLevel, Number(dayMap[day][key] ?? -Infinity));

    seriesSet.add(key);
  }

  return {
    data: Object.values(dayMap).sort(
      (a, b) => (a.dayNum as number) - (b.dayNum as number),
    ),
    series: Array.from(seriesSet),
  };
}

type GroupMap = Record<string, ChartGroup<DryingMoistureReading>>;

/** The verdict per series, under every spelling its readings use. */
function groupsBySeries(readings: DryingMoistureReading[], groups: GroupMap[string][]): GroupMap {
  const same = (a: string, b: string) => a.trim().toLowerCase() === b.trim().toLowerCase();
  const map: GroupMap = {};
  for (const r of readings) {
    const group = groups.find(
      (g) => same(g.location, r.location) && same(g.surfaceType, r.surfaceType),
    );
    if (group) map[seriesKey(r.location, r.surfaceType)] = group;
  }
  return map;
}

/** Colour for a series based on its standing moisture status */
function seriesColor(
  seriesK: string,
  groupMap: GroupMap,
  index: number,
): string {
  const group = groupMap[seriesK];
  if (!group) return seriesColour(index);
  const { status } = group.goal;
  // Status colours: the status table below names each state, so colour is
  // never the only cue.
  if (status === "dry") return CHART_STATUS.good;
  if (status === "drying") return CHART_STATUS.warning;
  if (status === "not-assessed") return CHART_NEUTRAL;
  return CHART_STATUS.critical;
}

// ── Custom Tooltip ────────────────────────────────────────────────

function CustomTooltip({ active, payload, label, readings, references }: any) {
  if (!active || !payload?.length) return null;

  return (
    <div className="bg-white dark:bg-slate-800 border border-neutral-200 dark:border-slate-700 rounded-xl p-3 shadow-lg text-xs space-y-1.5 min-w-[180px]">
      <p className="font-semibold text-neutral-700 dark:text-slate-200 mb-1">
        {label}
      </p>
      {payload.map((entry: any) => {
        // The point's own reading, not one rebuilt from its label: a rebuilt one
        // loses the report's target and can look dry when the report says wet.
        const source = (readings as DryingMoistureReading[]).find(
          (r) =>
            seriesKey(r.location, r.surfaceType) === entry.dataKey &&
            r.moistureLevel === entry.value,
        );
        if (!source) return null;
        const { location } = source;
        const goal = goalFor(source, references ?? {});
        const colors = STATUS_COLORS[goal.status];

        return (
          <div key={entry.dataKey} className="flex items-start gap-2 py-0.5">
            <div
              className="w-2 h-2 rounded-full flex-shrink-0 mt-1"
              style={{ backgroundColor: entry.color }}
            />
            <div className="flex-1 min-w-0">
              <p className="text-neutral-600 dark:text-slate-400 truncate">
                {location}
              </p>
              <div className="flex items-center gap-1.5">
                <span className={cn("font-bold", colors.text)}>
                  {entry.value}%
                </span>
                <span className="text-neutral-600 dark:text-slate-500">
                  / {goal.basis === "reference" ? "reference" : "guide"} ≤
                  {goal.target}%
                </span>
              </div>
            </div>
          </div>
        );
      })}
    </div>
  );
}

// ── Main Component ────────────────────────────────────────────────

const NO_REFERENCES: Record<string, number> = {};

export default function DryingProgressChart({
  readings: allReadings,
  references = NO_REFERENCES,
  inspectionStartDate,
  className,
  targetCurveParams,
}: DryingProgressChartProps) {
  const readings = plottableReadings(allReadings ?? []);
  // ── Empty state ──
  if (readings.length < 2) {
    return (
      <div
        className={cn(
          "flex flex-col items-center justify-center gap-3 py-12 rounded-xl border border-dashed",
          "border-neutral-200 dark:border-slate-700 bg-neutral-50 dark:bg-slate-800/20",
          className,
        )}
      >
        <Droplets size={32} className="text-neutral-700 dark:text-slate-600" />
        <div className="text-center">
          <p className="text-sm font-medium text-neutral-600 dark:text-slate-400">
            Not enough data yet
          </p>
          <p className="text-xs text-neutral-600 dark:text-slate-500 mt-0.5">
            At least 2 moisture readings are required to plot a drying curve
          </p>
        </div>
      </div>
    );
  }

  // ── Determine start date ──
  const startMs = inspectionStartDate
    ? new Date(inspectionStartDate).getTime()
    : Math.min(...readings.map((r) => new Date(r.recordedAt).getTime()));

  const { data, series } = buildChartData(readings, startMs);
  const groups = chartGroups(allReadings, (r) => goalFor(r, references));
  const groupMap = groupsBySeries(readings, groups);

  // Summary stats
  const countOf = (status: ChartReadingGoal["status"]) =>
    groups.filter((g) => g.goal.status === status).length;
  const dryCount = countOf("dry");
  const dryingCount = countOf("drying");
  const wetCount = countOf("wet");
  const notAssessedCount = countOf("not-assessed");

  // Find the most common material for the primary reference line
  const materialCounts: Record<string, number> = {};
  for (const r of readings) {
    const m = toMaterial(r.surfaceType);
    materialCounts[m] = (materialCounts[m] || 0) + 1;
  }
  const primaryMaterial =
    Object.entries(materialCounts).sort((a, b) => b[1] - a[1])[0]?.[0] ??
    "other";
  const primaryStd = getDryStandard(primaryMaterial);
  // Reference readings win; the guide line is drawn only when there is none.
  const referenceLines = chartReferenceLines(
    readings.map((r) => r.surfaceType),
    references,
  );
  const usesReference = referenceLines.length > 0;

  // ── Target curve computation (drying-rate model) ─────────────────
  // RA-9240: the curve starts from that material's own wettest first reading and
  // ends at its own goal. No curve when any reading of it could not be assessed.
  const curveGroups = targetCurveParams
    ? groups.filter((g) => toMaterial(g.surfaceType) === toMaterial(targetCurveParams.materialType))
    : [];
  const curveGroup = curveGroups.reduce<ChartGroup<DryingMoistureReading> | null>(
    (a, b) => (!a || (b.start?.moistureLevel ?? 0) > (a.start?.moistureLevel ?? 0) ? b : a),
    null,
  );
  const targetCurve: TargetCurveResult | null =
    targetCurveParams &&
    curveGroup?.start &&
    curveGroups.every((g) => g.goal.status !== "not-assessed")
    ? computeTargetCurve({
        initialMC: curveGroup.start.moistureLevel,
        goalMC: curveGroup.goal.target ?? undefined,
        materialType: targetCurveParams.materialType,
        category: targetCurveParams.category,
        waterClass: targetCurveParams.waterClass,
        roomVolumeM3: targetCurveParams.roomVolumeM3,
        dehumidifierCapacityLpd: targetCurveParams.dehumidifierCapacityLpd,
      })
    : null;

  // Build a lookup map of day → targetMC for chart overlay
  const targetByDay: Record<string, number> = {};
  if (targetCurve) {
    for (const pt of targetCurve.daily) {
      targetByDay[`Day ${pt.day}`] = pt.targetMC;
    }
  }

  // Merge target curve values into chart data points
  const chartData = targetCurve
    ? data.map((pt) => ({
        ...pt,
        __target: targetByDay[pt.day] ?? null,
        // Gap = actual latest reading minus target (positive = behind schedule)
        __gap:
          pt.__target != null
            ? Math.max(
                0,
                (Object.values(pt).find(
                  (v) =>
                    typeof v === "number" &&
                    v !== pt.dayNum &&
                    v !== pt.__target,
                ) as number | undefined) ?? 0,
              )
            : null,
      }))
    : data;

  // On/behind/ahead calculation using primary series vs target
  let trackingStatus: "on-track" | "ahead" | "behind" | null = null;
  if (targetCurve && data.length > 0) {
    const lastDay = data[data.length - 1];
    const lastDayLabel = lastDay.day as string;
    const tgt = targetByDay[lastDayLabel];
    // Find the minimum MC across active series on the last recorded day
    const seriesVals = series
      .filter((s) => curveGroups.includes(groupMap[s]))
      .map((s) => lastDay[s])
      .filter((v) => typeof v === "number") as number[];
    if (tgt != null && seriesVals.length > 0) {
      const worstActual = Math.max(...seriesVals);
      if (worstActual <= tgt - 2) trackingStatus = "ahead";
      else if (worstActual <= tgt + 2) trackingStatus = "on-track";
      else trackingStatus = "behind";
    }
  }

  return (
    <div className={cn("space-y-4", className)}>
      {/* Status summary */}
      <div className="flex flex-wrap gap-2">
        {dryCount > 0 && (
          <span className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-full text-xs font-medium bg-success-subtle text-success-subtle-foreground border border-success-subtle-foreground/30">
            <CheckCircle2 size={12} />
            {dryCount} location{dryCount > 1 ? "s" : ""} dry
          </span>
        )}
        {dryingCount > 0 && (
          <span className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-full text-xs font-medium bg-warning-subtle text-warning-subtle-foreground border border-warning-subtle-foreground/30">
            <TrendingDown size={12} />
            {dryingCount} drying
          </span>
        )}
        {wetCount > 0 && (
          <span className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-full text-xs font-medium bg-destructive-subtle text-destructive-subtle-foreground border border-destructive-subtle-foreground/30">
            <AlertTriangle size={12} />
            {wetCount} still wet
          </span>
        )}
        {notAssessedCount > 0 && (
          <span className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-full text-xs font-medium border border-neutral-300 dark:border-slate-600 text-neutral-700 dark:text-slate-300">
            {notAssessedCount} not assessed
          </span>
        )}

        {/* Projected completion badge */}
        {targetCurve && targetCurve.projectedCompletionDay > 0 && (
          <span className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-full text-xs font-medium bg-brand-navy/10 text-brand-navy dark:bg-brand-gold/10 dark:text-brand-gold border border-brand-navy/20 dark:border-brand-gold/30">
            <Calendar size={12} />
            Projected complete Day {targetCurve.projectedCompletionDay}
          </span>
        )}

        {/* On-track indicator */}
        {trackingStatus === "ahead" && (
          <span className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-full text-xs font-medium bg-success-subtle text-success-subtle-foreground border border-success-subtle-foreground/30">
            <TrendingDown size={12} />
            Ahead of schedule
          </span>
        )}
        {trackingStatus === "on-track" && (
          <span className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-full text-xs font-medium bg-info-subtle text-info-subtle-foreground border border-info-subtle-foreground/30">
            <CheckCircle2 size={12} />
            On track
          </span>
        )}
        {trackingStatus === "behind" && (
          <span className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-full text-xs font-medium bg-warning-subtle text-warning-subtle-foreground border border-warning-subtle-foreground/30">
            <AlertTriangle size={12} />
            Behind schedule
          </span>
        )}
      </div>

      {/* Chart */}
      <div className="rounded-xl border border-neutral-200 dark:border-slate-700 bg-white dark:bg-slate-800/30 p-4">
        <div className="flex items-start justify-between mb-4 gap-2">
          <div>
            <h4 className="text-sm font-semibold text-neutral-900 dark:text-white">
              Drying Progress Curve
            </h4>
            <p className="text-xs text-neutral-600 dark:text-slate-500 mt-0.5">
              Moisture % per location over the drying period
              {targetCurve && " · dashed = target curve"}
            </p>
          </div>
          {usesReference ? (
            <div className="text-right text-xs text-neutral-600 dark:text-slate-500 flex-shrink-0">
              <p className="font-medium">Reference readings</p>
              {referenceLines.map((l) => (
                <p key={l.material}>
                  {l.material} ≤{l.target}%
                </p>
              ))}
            </div>
          ) : (
            <div className="text-right text-xs text-neutral-600 dark:text-slate-500 flex-shrink-0">
              <p className="font-medium">{primaryStd.label}</p>
              <p>Guide ≤{primaryStd.dryThreshold}%</p>
              <p>{MOISTURE_GUIDE_LABEL}</p>
            </div>
          )}
        </div>

        <ResponsiveContainer width="100%" height={280}>
          <ComposedChart
            data={chartData as SeriesPoint[]}
            margin={{ top: 4, right: 8, left: -16, bottom: 4 }}
          >
            <CartesianGrid
              strokeDasharray="3 3"
              stroke={CHART_CHROME.grid}
            />
            <XAxis
              dataKey="day"
              tick={{ fontSize: 11, fill: "currentColor" }}
              className="text-neutral-600 dark:text-slate-500"
              tickLine={false}
              axisLine={false}
            />
            <YAxis
              domain={[0, 100]}
              tick={{ fontSize: 11, fill: "currentColor" }}
              className="text-neutral-600 dark:text-slate-500"
              tickLine={false}
              axisLine={false}
              tickFormatter={(v) => `${v}%`}
            />
            <Tooltip
              content={
                <CustomTooltip readings={readings} references={references} />
              }
            />
            <Legend
              iconType="circle"
              iconSize={8}
              wrapperStyle={{ fontSize: 11, paddingTop: 8 }}
            />

            {/* Goal line: reference readings first, the guide only without one */}
            {usesReference ? (
              referenceLines.map((l) => (
                <ReferenceLine
                  key={`ref-${l.material}`}
                  y={l.target}
                  stroke={CHART_CHROME.reference}
                  strokeDasharray="6 3"
                  label={{
                    value: `Reference ${l.material} ≤${l.target}%`,
                    position: "insideTopRight",
                    fontSize: 10,
                    fill: CHART_CHROME.reference,
                  }}
                />
              ))
            ) : (
              <ReferenceLine
                y={primaryStd.dryThreshold}
                stroke={CHART_CHROME.reference}
                strokeDasharray="6 3"
                label={{
                  value: `Guide ≤${primaryStd.dryThreshold}%`,
                  position: "insideTopRight",
                  fontSize: 10,
                  fill: CHART_CHROME.reference,
                }}
              />
            )}

            {/* Target curve overlay — dashed navy line */}
            {targetCurve && (
              <>
                {/* Gap shading under the target curve (neutral, faint) */}
                <Area
                  type="monotone"
                  dataKey="__target"
                  name="Target curve"
                  stroke="none"
                  fill={CHART_NEUTRAL}
                  fillOpacity={0.1}
                  legendType="none"
                  connectNulls
                  dot={false}
                  activeDot={false}
                  isAnimationActive={false}
                />
                {/* Dashed target line, in ink so it reads on light and dark */}
                <Line
                  type="monotone"
                  dataKey="__target"
                  name="Target curve (guide end point)"
                  stroke={CHART_CHROME.ink}
                  strokeWidth={2}
                  strokeDasharray="8 4"
                  dot={false}
                  activeDot={false}
                  connectNulls
                  isAnimationActive={false}
                />
              </>
            )}

            {/* One solid line per location-material series */}
            {series.map((s, i) => {
              const color = seriesColor(s, groupMap, i);
              return (
                <Line
                  key={s}
                  type="monotone"
                  dataKey={s}
                  name={s}
                  stroke={color}
                  strokeWidth={2.5}
                  dot={{ r: 4.5, fill: color, strokeWidth: 0 }}
                  activeDot={{ r: 6, strokeWidth: 2, stroke: CHART_CHROME.surface }}
                  connectNulls
                />
              );
            })}
          </ComposedChart>
        </ResponsiveContainer>
      </div>

      {/* Per-location status table */}
      {groups.length > 0 && (
        <div className="rounded-xl border border-neutral-200 dark:border-slate-700 overflow-hidden">
          <div className="px-4 py-2.5 bg-neutral-50 dark:bg-slate-800/50 border-b border-neutral-200 dark:border-slate-700">
            <p className="text-xs font-semibold uppercase tracking-wide text-neutral-600 dark:text-slate-400">
              Location Summary — Readings That Count
            </p>
          </div>
          <table className="w-full text-sm">
            <thead>
              <tr className="text-left">
                <th className="px-4 py-2.5 text-xs font-medium text-neutral-600 dark:text-slate-500">
                  Location
                </th>
                <th className="px-4 py-2.5 text-xs font-medium text-neutral-600 dark:text-slate-500">
                  Material
                </th>
                <th className="px-4 py-2.5 text-xs font-medium text-neutral-600 dark:text-slate-500 text-right">
                  Reading
                </th>
                <th className="px-4 py-2.5 text-xs font-medium text-neutral-600 dark:text-slate-500 text-right">
                  Target
                </th>
                <th className="px-4 py-2.5 text-xs font-medium text-neutral-600 dark:text-slate-500 text-right">
                  Status
                </th>
              </tr>
            </thead>
            <tbody className="divide-y divide-neutral-100 dark:divide-slate-700">
              {groups.map(({ location, surfaceType, reading: r, goal }) => {
                const std = getDryStandard(toMaterial(surfaceType));
                const status = goal.status;
                const colors = STATUS_COLORS[status];

                return (
                  <tr
                    key={seriesKey(location, surfaceType)}
                    className="bg-white dark:bg-slate-800/20 hover:bg-neutral-50 dark:hover:bg-slate-800/40 transition-colors"
                  >
                    <td className="px-4 py-2.5 font-medium text-neutral-900 dark:text-white">
                      {r.location}
                    </td>
                    <td className="px-4 py-2.5 text-neutral-600 dark:text-slate-400">
                      {std.label}
                    </td>
                    <td
                      className={cn(
                        "px-4 py-2.5 text-right font-semibold tabular-nums",
                        colors.text,
                      )}
                    >
                      {readingWithUnit(r.moistureLevel, r.unit)}
                    </td>
                    <td className="px-4 py-2.5 text-right text-neutral-600 dark:text-slate-500 tabular-nums">
                      {goal.target === null ? (
                        "—"
                      ) : (
                        <>
                          ≤{goal.target}%{" "}
                          <span className="text-[10px]">
                            ({goal.basis === "reference" ? "reference" : "guide"})
                          </span>
                        </>
                      )}
                    </td>
                    <td className="px-4 py-2.5 text-right">
                      <span
                        className={cn(
                          "inline-flex items-center gap-1 text-xs px-2 py-0.5 rounded-full",
                          colors.bg,
                          colors.text,
                          colors.border,
                          "border",
                        )}
                      >
                        {status === "dry" && <CheckCircle2 size={10} />}
                        {status === "drying" && <TrendingDown size={10} />}
                        {status === "wet" && <AlertTriangle size={10} />}
                        {status === "not-assessed"
                          ? NOT_ASSESSED_LABEL
                          : status.charAt(0).toUpperCase() + status.slice(1)}
                      </span>
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}
    </div>
  );
}
