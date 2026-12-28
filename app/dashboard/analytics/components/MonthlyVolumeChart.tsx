"use client";

import { useState, useEffect, useRef } from "react";
import {
  Bar,
  XAxis,
  YAxis,
  CartesianGrid,
  Tooltip,
  Legend,
  ResponsiveContainer,
  ComposedChart,
  Line,
} from "recharts";
import {
  Loader2,
  TrendingUp,
  TrendingDown,
  Minus,
  Calendar,
  Target,
  Award,
  AlertCircle,
} from "lucide-react";
import { cn } from "@/lib/utils";
import {
  CHART_CHROME,
  CHART_SERIES,
  CHART_TOOLTIP_STYLE,
} from "@/lib/charts/palette";

// Slots assigned in order: total reports, unfinished, finished. Those two
// stack against each other, and slots 2 and 3 are a validated pair.
// Revenue is a single series, so it takes slot 1 as it does across analytics.
const TOTAL_COLOUR = CHART_SERIES[0];
const PENDING_COLOUR = CHART_SERIES[1];
const COMPLETED_COLOUR = CHART_SERIES[2];
const REVENUE_COLOUR = CHART_SERIES[0];

interface MonthlyData {
  month: string;
  monthLabel: string;
  reports: number;
  revenue: number;
  completed: number;
  pending: number;
}

interface Summary {
  totalReports: number;
  totalRevenue: number | null;
  avgMonthlyReports: number;
  avgMonthlyRevenue: number;
  /** Null when there were none before to measure against. */
  growthRate: number | null;
  bestMonth: { label: string; reports: number } | null;
  worstMonth: { label: string; reports: number } | null;
  ytd: { reports: number; revenue: number | null };
}

interface MonthlyVolumeChartProps {
  /** The page's filters. The months shown don't follow its date range. */
  filters?: Record<string, string>;
  months?: number;
  /** Told what the months were read from, so the page can keep its cards together. */
  onAsOf?: (asOf: string | undefined) => void;
}

const NO_FILTERS: Record<string, string> = {};

export default function MonthlyVolumeChart({
  filters = NO_FILTERS,
  months = 12,
  onAsOf,
}: MonthlyVolumeChartProps) {
  const [data, setData] = useState<MonthlyData[]>([]);
  const [summary, setSummary] = useState<Summary | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [viewMode, setViewMode] = useState<"reports" | "revenue">("reports");

  const tellPage = useRef(onAsOf);
  useEffect(() => {
    tellPage.current = onAsOf;
  }, [onAsOf]);

  useEffect(() => {
    // A slower answer to an earlier choice must not replace this one's.
    let current = true;
    const fetchData = async () => {
      try {
        setLoading(true);
        setError(null);

        const url = new URL(
          "/api/analytics/monthly-volume",
          window.location.origin,
        );
        for (const [name, value] of Object.entries(filters)) {
          url.searchParams.set(name, value);
        }
        url.searchParams.set("months", String(months));

        const res = await fetch(url);
        if (!res.ok) throw new Error("Failed to fetch monthly data");

        const json = await res.json();
        if (!current) return;
        setData(json.monthlyData || []);
        setSummary(json.summary || null);
        tellPage.current?.(json.asOf);
      } catch (err) {
        if (!current) return;
        console.error("Error fetching monthly volume:", err);
        setError(err instanceof Error ? err.message : "Failed to load data");
      } finally {
        if (current) setLoading(false);
      }
    };

    fetchData();
    return () => {
      current = false;
    };
  }, [filters, months]);

  if (loading) {
    return (
      <div
        className={cn(
          "p-6 rounded-lg border",
          "border-neutral-200 dark:border-slate-700/60",
          "bg-white dark:bg-slate-900/50",
        )}
      >
        <div className="h-[400px] flex items-center justify-center">
          <div className="text-center space-y-4">
            <Loader2 className="w-8 h-8 text-info animate-spin mx-auto" />
            <p
              className={cn("text-sm", "text-muted-foreground")}
            >
              Loading monthly data...
            </p>
          </div>
        </div>
      </div>
    );
  }

  if (error) {
    return (
      <div
        className={cn(
          "p-6 rounded-lg border",
          "border-red-200 dark:border-red-500/30",
          "bg-red-50 dark:bg-red-500/10",
        )}
      >
        <div className="flex items-center gap-3">
          <AlertCircle className="w-5 h-5 text-destructive" />
          <p className={cn("text-sm", "text-destructive")}>
            {error}
          </p>
        </div>
      </div>
    );
  }

  const growth = summary?.growthRate === null ? 1 : (summary?.growthRate ?? 0);
  const GrowthIcon = growth > 0 ? TrendingUp : growth < 0 ? TrendingDown : Minus;
  const growthColour =
    growth > 0 ? "text-success" : growth < 0 ? "text-destructive" : "text-muted-foreground";
  const currentMonth = data[data.length - 1];
  const previousMonth = data[data.length - 2];

  return (
    <div className="space-y-6">
      {/* Header with Summary Cards */}
      <div
        className={cn(
          "p-6 rounded-lg border",
          "border-neutral-200 dark:border-slate-700/60",
          "bg-white dark:bg-slate-900/50",
        )}
      >
        <div className="flex items-center justify-between mb-6">
          <div>
            <h3
              className={cn(
                "font-semibold text-lg",
                "text-foreground",
              )}
            >
              Monthly Report Volume
            </h3>
            <p
              className={cn(
                "text-sm mt-1",
                "text-muted-foreground",
              )}
            >
              Track your report production over the last {months} months
            </p>
          </div>
          <div className="flex gap-2">
            <button
              onClick={() => setViewMode("reports")}
              className={cn(
                "px-3 py-1.5 rounded-lg text-sm font-medium transition-all",
                viewMode === "reports"
                  ? "bg-primary text-primary-foreground shadow-sm"
                  : cn(
                      "bg-muted",
                      "text-foreground/90",
                      "hover:bg-muted",
                    ),
              )}
            >
              Reports
            </button>
            {/* RA-8494: no revenue view for a user who may not see money
                (the API withholds revenue as null). */}
            {summary?.totalRevenue != null && (
            <button
              onClick={() => setViewMode("revenue")}
              className={cn(
                "px-3 py-1.5 rounded-lg text-sm font-medium transition-all",
                viewMode === "revenue"
                  ? "bg-primary text-primary-foreground shadow-sm"
                  : cn(
                      "bg-muted",
                      "text-foreground/90",
                      "hover:bg-muted",
                    ),
              )}
            >
              Revenue
            </button>
            )}
          </div>

        </div>

        {/* Summary Stats */}
        {summary && (
          <div className="grid grid-cols-2 md:grid-cols-4 gap-4 mb-6">
            <div
              className={cn(
                "p-4 rounded-lg border",
                "bg-white dark:bg-slate-900/50",
                "border-neutral-200 dark:border-slate-700/60",
              )}
            >
              <div className="flex items-center gap-2 mb-2">
                <Calendar className="w-4 h-4 text-info" />
                <p
                  className={cn(
                    "text-xs",
                    "text-muted-foreground",
                  )}
                >
                  This Month
                </p>
              </div>
              <p
                className={cn(
                  "text-2xl font-bold",
                  "text-foreground",
                )}
              >
                {currentMonth?.reports || 0}
              </p>
              {previousMonth && (
                <p
                  className={cn(
                    "text-xs mt-1",
                    currentMonth.reports > previousMonth.reports
                      ? "text-success"
                      : currentMonth.reports < previousMonth.reports
                        ? "text-destructive"
                        : "text-muted-foreground",
                  )}
                >
                  {currentMonth.reports > previousMonth.reports ? "+" : ""}
                  {currentMonth.reports - previousMonth.reports} vs last month
                </p>
              )}
            </div>

            <div
              className={cn(
                "p-4 rounded-lg border",
                "bg-white dark:bg-slate-900/50",
                "border-neutral-200 dark:border-slate-700/60",
              )}
            >
              <div className="flex items-center gap-2 mb-2">
                <Target className="w-4 h-4 text-muted-foreground" />
                <p
                  className={cn(
                    "text-xs",
                    "text-muted-foreground",
                  )}
                >
                  Monthly Avg
                </p>
              </div>
              <p
                className={cn(
                  "text-2xl font-bold",
                  "text-foreground",
                )}
              >
                {summary.avgMonthlyReports}
              </p>
              <p
                className={cn(
                  "text-xs mt-1",
                  "text-muted-foreground",
                )}
              >
                reports/month
              </p>
            </div>

            <div
              className={cn(
                "p-4 rounded-lg border",
                growth > 0
                  ? "bg-success/10 border-success/30"
                  : growth < 0
                    ? "bg-destructive/10 border-destructive/30"
                    : "border-neutral-200 dark:border-slate-700/60",
              )}
            >
              <div className="flex items-center gap-2 mb-2">
                <GrowthIcon className={cn("w-4 h-4", growthColour)} />
                <p
                  className={cn(
                    "text-xs",
                    "text-muted-foreground",
                  )}
                >
                  Growth Rate
                </p>
              </div>
              <p
                className={cn(
                  "text-2xl font-bold",
                  growthColour,
                )}
              >
                {summary.growthRate === null
                  ? "New"
                  : `${growth > 0 ? "+" : ""}${summary.growthRate}%`}
              </p>
              <p
                className={cn(
                  "text-xs mt-1",
                  "text-muted-foreground",
                )}
              >
                last 3 months vs the 3 before
              </p>
            </div>

            <div
              className={cn(
                "p-4 rounded-lg border",
                "bg-white dark:bg-slate-900/50",
                "border-neutral-200 dark:border-slate-700/60",
              )}
            >
              <div className="flex items-center gap-2 mb-2">
                <Award className="w-4 h-4 text-warning" />
                <p
                  className={cn(
                    "text-xs",
                    "text-muted-foreground",
                  )}
                >
                  Best Month
                </p>
              </div>
              <p
                className={cn(
                  "text-2xl font-bold",
                  "text-foreground",
                )}
              >
                {summary.bestMonth?.reports || 0}
              </p>
              <p
                className={cn(
                  "text-xs mt-1",
                  "text-muted-foreground",
                )}
              >
                {summary.bestMonth?.label || "N/A"}
              </p>
            </div>
          </div>
        )}

        {/* Main Chart */}
        <ResponsiveContainer width="100%" height={350}>
          <ComposedChart data={data}>
            <defs>
              <linearGradient
                id="colorVolumeReports"
                x1="0"
                y1="0"
                x2="0"
                y2="1"
              >
                <stop offset="5%" stopColor={TOTAL_COLOUR} stopOpacity={0.8} />
                <stop offset="95%" stopColor={TOTAL_COLOUR} stopOpacity={0.3} />
              </linearGradient>
              <linearGradient
                id="colorVolumeRevenue"
                x1="0"
                y1="0"
                x2="0"
                y2="1"
              >
                <stop offset="5%" stopColor={REVENUE_COLOUR} stopOpacity={0.8} />
                <stop offset="95%" stopColor={REVENUE_COLOUR} stopOpacity={0.3} />
              </linearGradient>
            </defs>
            <CartesianGrid
              strokeDasharray="3 3"
              className="stroke-border"
            />
            <XAxis
              dataKey="monthLabel"
              className="text-muted-foreground"
              style={{ fontSize: "12px" }}
              angle={-45}
              textAnchor="end"
              height={80}
            />
            <YAxis
              className="text-muted-foreground"
              style={{ fontSize: "12px" }}
              label={{
                value: viewMode === "reports" ? "Reports" : "Revenue ($)",
                angle: -90,
                position: "insideLeft",
                style: { textAnchor: "middle", fill: CHART_CHROME.axis },
              }}
            />
            <Tooltip
              contentStyle={CHART_TOOLTIP_STYLE}
              formatter={
                ((value: any, name: string) => {
                  if (name === "reports") return [value, "Reports"];
                  if (name === "revenue")
                    return [value == null ? "" : `$${value.toLocaleString()}`, "Revenue"];
                  if (name === "completed") return [value, "Finished"];
                  if (name === "pending") return [value, "Unfinished"];
                  return [value, name];
                }) as any
              }
            />
            <Legend />
            {viewMode === "reports" ? (
              <>
                <Bar
                  dataKey="completed"
                  stackId="reports"
                  fill={COMPLETED_COLOUR}
                  name="Finished"
                  radius={[0, 0, 0, 0]}
                />
                <Bar
                  dataKey="pending"
                  stackId="reports"
                  fill={PENDING_COLOUR}
                  name="Unfinished"
                  radius={[4, 4, 0, 0]}
                />
                <Line
                  type="monotone"
                  dataKey="reports"
                  stroke={TOTAL_COLOUR}
                  strokeWidth={2}
                  dot={{ fill: TOTAL_COLOUR, r: 4 }}
                  name="Total Reports"
                />
              </>
            ) : (
              <Bar
                dataKey="revenue"
                fill="url(#colorVolumeRevenue)"
                name="Revenue"
                radius={[4, 4, 0, 0]}
              />
            )}
          </ComposedChart>
        </ResponsiveContainer>
        {viewMode === "reports" && (
          <p className="mt-2 text-xs text-muted-foreground">
            Finished means approved, completed, or given a completion date.
          </p>
        )}
      </div>

      {/* YTD Summary */}
      {summary && (
        <div
          className={cn(
            "p-6 rounded-lg border",
            "border-neutral-200 dark:border-slate-700/60",
            "bg-white dark:bg-slate-900/50",
          )}
        >
          <h4
            className={cn(
              "font-semibold mb-4",
              "text-foreground",
            )}
          >
            Totals
          </h4>
          <div className="grid grid-cols-2 md:grid-cols-4 gap-4">
            <div>
              <p
                className={cn(
                  "text-xs mb-1",
                  "text-muted-foreground",
                )}
              >
                YTD Reports
              </p>
              <p
                className={cn(
                  "text-xl font-bold",
                  "text-foreground",
                )}
              >
                {summary.ytd.reports}
              </p>
            </div>
            {summary.ytd.revenue != null && (
            <div>
              <p
                className={cn(
                  "text-xs mb-1",
                  "text-muted-foreground",
                )}
              >
                YTD Revenue
              </p>
              <p className={cn("text-xl font-bold text-success")}>
                ${summary.ytd.revenue.toLocaleString()}
              </p>
            </div>
            )}
            <div>
              <p
                className={cn(
                  "text-xs mb-1",
                  "text-muted-foreground",
                )}
              >
                Last {data.length} months: Reports
              </p>
              <p
                className={cn(
                  "text-xl font-bold",
                  "text-foreground",
                )}
              >
                {summary.totalReports}
              </p>
            </div>
            {summary.totalRevenue != null && (
            <div>
              <p
                className={cn(
                  "text-xs mb-1",
                  "text-muted-foreground",
                )}
              >
                Last {data.length} months: Revenue
              </p>
              <p className={cn("text-xl font-bold text-success")}>
                ${summary.totalRevenue.toLocaleString()}
              </p>
            </div>
            )}
          </div>
        </div>
      )}
    </div>
  );
}
