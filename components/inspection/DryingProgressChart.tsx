"use client";

/**
 * DryingProgressChart
 *
 * Plots moisture readings as a multi-day drying curve per location/material.
 * X-axis: Day 1, Day 2, Day 3 … (relative to first reading per location)
 * Y-axis: Moisture level (%)
 * Goal line: the job's reference reading, one line per material and meter scale
 * on the chart that has one (RA-8509). Only when there is none, the starting guide value (not
 * a standard, RA-8508), and only when every material shares it.
 *
 * Each monitored point becomes its own series; without point names, each
 * location-material pair does.
 * Lines are coloured:
 *   green  — latest reading is at or below its goal (reference, else guide)
 *   amber  — latest reading is above its goal but not in the wet band
 *   red    — latest reading is in the wet band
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
  ComposedChart,
} from "recharts";
import {
  CheckCircle2,
  AlertTriangle,
  TrendingDown,
  Droplets,
} from "lucide-react";
import { dryingDayNumber } from "@/lib/drying/day-number";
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
  chartSharedGuide,
  canCompare,
  chartGuideText,
  goalLabel,
  goalText,
  STATUS_COLORS,
  MOISTURE_GUIDE_LABEL,
  type ChartReadingGoal,
} from "@/lib/iicrc-dry-standards";
import { moistureText } from "@/lib/moisture/units";
import { newestFirst } from "@/lib/moisture/latest-monitoring-readings";
// ── Types ────────────────────────────────────────────────────────

export interface DryingMoistureReading {
  id: string;
  location: string;
  surfaceType: string; // matches material keys in MOISTURE_GUIDE_VALUES
  moistureLevel: number;
  depth: string;
  recordedAt: string;
  /** The report's name for the monitored point, whatever its material was called. */
  point?: string;
  meterType?: string;
  /** Recorded unit; a reference applies only to a moisture-content reading. */
  unit?: string | null;
  /** The scale was worked out from the point's other readings. */
  unitAssumed?: true;
  unplaced?: true;
  scaleUnclear?: true;
  /** YYYY-MM-DD where the business works; two dates are always two days. */
  date?: string;
  /** The goal the report judged this reading against, when it says. */
  target?: number | null;
}

interface DryingProgressChartProps {
  readings: DryingMoistureReading[];
  /** The job's reference readings: `pickReferenceReadings(...)` (RA-8509). */
  references?: Record<string, number>;
  /**
   * YYYY-MM-DD where the business works, from the same report as the readings'
   * `date`: Day 1. Never worked out on this device, whose calendar may differ.
   */
  startDate?: string;
  className?: string;
}

// ── Helpers ───────────────────────────────────────────────────────


/** The point's own name, else its location and material. */
function seriesKey(r: DryingMoistureReading) {
  return r.point ?? `${r.location} (${r.surfaceType})`;
}

/** Goal for a reading: its reference, else the goal set for the job, else its guide row. */
function goalFor(
  r: Pick<DryingMoistureReading, "surfaceType" | "moistureLevel" | "unit" | "target" | "unplaced" | "scaleUnclear">,
  references: Record<string, number>,
): ChartReadingGoal {
  return chartReadingGoal(r, references);
}

interface SeriesPoint {
  day: string;
  dayNum: number;
  /** The reading behind each value, for the tooltip. */
  drawn: Record<string, DryingMoistureReading>;
  [key: string]: number | string | Record<string, DryingMoistureReading>;
}

/** YYYY-MM-DD on this device's calendar. */
const localDate = (at: string) => new Date(at).toLocaleDateString("en-CA");

/** The reading's calendar day: a late reading and the next morning's are two. */
const dateOf = (r: DryingMoistureReading) => r.date ?? localDate(r.recordedAt);

function buildChartData(readings: DryingMoistureReading[], startDate: string) {
  // Group readings into day buckets per series
  const dayMap: Record<string, SeriesPoint> = {};
  const seriesSet = new Set<string>();

  // Newest last, so the wetter of two at the same time is the one drawn.
  const sorted = [...readings].sort(newestFirst).reverse();

  for (const r of sorted) {
    const dayNum = dryingDayNumber(dateOf(r), startDate);
    const day = `Day ${dayNum}`;
    const key = seriesKey(r);

    if (!dayMap[day]) {
      dayMap[day] = { day, dayNum, drawn: {} };
    }

    // If multiple readings in same day for same series, take the latest
    dayMap[day][key] = r.moistureLevel;
    dayMap[day].drawn[key] = r;

    seriesSet.add(key);
  }

  return {
    data: Object.values(dayMap).sort(
      (a, b) => (a.dayNum as number) - (b.dayNum as number),
    ),
    series: Array.from(seriesSet),
  };
}

/** Latest reading per series */
function getLatestReadings(readings: DryingMoistureReading[]) {
  const latest: Record<string, DryingMoistureReading> = {};
  for (const r of [...readings].sort(newestFirst)) latest[seriesKey(r)] ??= r;
  return latest;
}

/** Colour for a series based on latest moisture status */
function seriesColor(
  seriesK: string,
  latestMap: Record<string, DryingMoistureReading>,
  index: number,
  references: Record<string, number>,
): string {
  const reading = latestMap[seriesK];
  if (!reading) return seriesColour(index);
  const { status } = goalFor(reading, references);
  // Status colours: the status table below names each state, so colour is
  // never the only cue.
  if (status === "dry") return CHART_STATUS.good;
  if (status === "drying") return CHART_STATUS.warning;
  if (status === "unresolved") return CHART_NEUTRAL;
  return CHART_STATUS.critical;
}

// ── Custom Tooltip ────────────────────────────────────────────────

function CustomTooltip({ active, payload, label, latestMap, references }: any) {
  if (!active || !payload?.length) return null;

  return (
    <div className="bg-white dark:bg-slate-800 border border-neutral-200 dark:border-slate-700 rounded-xl p-3 shadow-lg text-xs space-y-1.5 min-w-[180px]">
      <p className="font-semibold text-neutral-700 dark:text-slate-200 mb-1">
        {label}
      </p>
      {payload.map((entry: any) => {
        const source: DryingMoistureReading | undefined =
          entry.payload?.drawn?.[entry.dataKey] ?? latestMap?.[entry.dataKey];
        const goal = goalFor(
          { surfaceType: source?.surfaceType ?? "", moistureLevel: entry.value, unit: source?.unit, target: source?.target, unplaced: source?.unplaced, scaleUnclear: source?.scaleUnclear },
          references ?? {},
        );
        const colors = STATUS_COLORS[goal.status];

        return (
          <div key={entry.dataKey} className="flex items-start gap-2 py-0.5">
            <div
              className="w-2 h-2 rounded-full flex-shrink-0 mt-1"
              style={{ backgroundColor: entry.color }}
            />
            <div className="flex-1 min-w-0">
              <p className="text-neutral-600 dark:text-slate-400 truncate">
                {source?.location ?? entry.dataKey}
              </p>
              <div className="flex items-center gap-1.5">
                <span className={cn("font-bold", colors.text)}>
                  {moistureText(entry.value, source?.unit, source?.unitAssumed)}
                </span>
                <span className="text-neutral-600 dark:text-slate-500">
                  / {goalLabel(goal, source?.unit)}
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
  readings,
  references = NO_REFERENCES,
  startDate: reportStart,
  className,
}: DryingProgressChartProps) {
  // ── Empty state ──
  if (!readings || readings.length < 2) {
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

  // Day 1 is the job's first day, or the first reading's when that is earlier.
  const startDate = [
    ...readings.map(dateOf),
    ...(reportStart ? [reportStart] : []),
  ].sort()[0];

  const { data, series } = buildChartData(readings, startDate);
  const latestMap = getLatestReadings(readings);

  // Summary stats
  const dryCount = series.filter((s) => {
    const r = latestMap[s];
    if (!r) return false;
    return goalFor(r, references).status === "dry";
  }).length;
  const dryingCount = series.filter((s) => {
    const r = latestMap[s];
    if (!r) return false;
    return goalFor(r, references).status === "drying";
  }).length;
  // Nothing to hold these to yet, however high or low they read.
  const notComparedCount = series.filter((s) => {
    const r = latestMap[s];
    return r ? goalFor(r, references).status === "unresolved" : false;
  }).length;
  const wetCount = series.length - dryCount - dryingCount - notComparedCount;

  const guide = chartSharedGuide(readings, references);
  const materials = [...new Set(readings.map((r) => r.surfaceType))];
  // Reference readings win; the guide line is drawn only when there is none.
  const referenceLines = chartReferenceLines(readings, references);
  const usesReference = referenceLines.length > 0;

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
        {notComparedCount > 0 && (
          <span className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-full text-xs font-medium bg-warning-subtle text-warning-subtle-foreground border border-warning-subtle-foreground/30">
            <AlertTriangle size={12} />
            {notComparedCount} can&apos;t be compared yet: a matching reference is needed
          </span>
        )}
        {wetCount > 0 && (
          <span className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-full text-xs font-medium bg-destructive-subtle text-destructive-subtle-foreground border border-destructive-subtle-foreground/30">
            <AlertTriangle size={12} />
            {wetCount} still wet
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
            </p>
          </div>
          {usesReference ? (
            <div className="text-right text-xs text-neutral-600 dark:text-slate-500 flex-shrink-0">
              <p className="font-medium">Reference readings</p>
              {referenceLines.map((l) => (
                <p key={`${l.label} ${l.target}`}>
                  {l.label} ≤{l.target}%
                </p>
              ))}
            </div>
          ) : (
            <div className="text-right text-xs text-neutral-600 dark:text-slate-500 flex-shrink-0">
              <p className="font-medium">{materials.join(", ")}</p>
              <p>{chartGuideText(readings, references)}</p>
              <p>{MOISTURE_GUIDE_LABEL}</p>
            </div>
          )}
        </div>

        <ResponsiveContainer width="100%" height={280}>
          <ComposedChart
            data={data}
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
                <CustomTooltip latestMap={latestMap} references={references} />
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
                  key={`ref-${l.label}-${l.target}`}
                  y={l.target}
                  stroke={CHART_CHROME.reference}
                  strokeDasharray="6 3"
                  label={{
                    value: `Reference ${l.label} ≤${l.target}%`,
                    position: "insideTopRight",
                    fontSize: 10,
                    fill: CHART_CHROME.reference,
                  }}
                />
              ))
            ) : guide === null ? null : (
              <ReferenceLine
                y={guide}
                stroke={CHART_CHROME.reference}
                strokeDasharray="6 3"
                label={{
                  value: chartGuideText(readings, references),
                  position: "insideTopRight",
                  fontSize: 10,
                  fill: CHART_CHROME.reference,
                }}
              />
            )}

            {/* One solid line per location-material series */}
            {series.map((s, i) => {
              const color = seriesColor(s, latestMap, i, references);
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
      {series.length > 0 && (
        <div className="rounded-xl border border-neutral-200 dark:border-slate-700 overflow-hidden">
          <div className="px-4 py-2.5 bg-neutral-50 dark:bg-slate-800/50 border-b border-neutral-200 dark:border-slate-700">
            <p className="text-xs font-semibold uppercase tracking-wide text-neutral-600 dark:text-slate-400">
              Location Summary — Latest Readings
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
              {series.map((s) => {
                const r = latestMap[s];
                if (!r) return null;
                const goal = goalFor(r, references);
                const status = goal.status;
                const colors = STATUS_COLORS[status];

                return (
                  <tr
                    key={s}
                    className="bg-white dark:bg-slate-800/20 hover:bg-neutral-50 dark:hover:bg-slate-800/40 transition-colors"
                  >
                    <td className="px-4 py-2.5 font-medium text-neutral-900 dark:text-white">
                      {r.location}
                    </td>
                    <td className="px-4 py-2.5 text-neutral-600 dark:text-slate-400">
                      {r.surfaceType}
                    </td>
                    <td
                      className={cn(
                        "px-4 py-2.5 text-right font-semibold tabular-nums",
                        colors.text,
                      )}
                    >
                      {moistureText(r.moistureLevel, r.unit, r.unitAssumed)}
                    </td>
                    <td className="px-4 py-2.5 text-right text-neutral-600 dark:text-slate-500 tabular-nums">
                      {goalText(goal, r.unit)}
                      {canCompare(goal) && <span className="text-[10px]"> ({goal.basis})</span>}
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
                        {status === "unresolved"
                          ? "Can't compare"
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
