"use client";

import {
  Area,
  Bar,
  XAxis,
  YAxis,
  CartesianGrid,
  Tooltip,
  Legend,
  ResponsiveContainer,
  ComposedChart,
} from "recharts";
import { Loader2 } from "lucide-react";
import { cn } from "@/lib/utils";
import { CHART_SERIES, CHART_TOOLTIP_STYLE } from "@/lib/charts/palette";

// Revenue and reports keep the slots they have across analytics.
const REVENUE_COLOUR = CHART_SERIES[0];
const REPORTS_COLOUR = CHART_SERIES[1];

const TooltipAny = Tooltip as any;

interface RevenueChartData {
  date: string;
  /** Null for a reader who may not see prices: the chart then counts reports. */
  revenue: number | null;
  reports?: number;
}

interface RevenueChartProps {
  data: RevenueChartData[];
  loading?: boolean;
  dateRange?: string;
  /** Revenue by calendar day, whatever the chart groups by. Null when prices are hidden. */
  daily?: { average: { revenue: number | null }; highest: { revenue: number | null } };
}

export default function RevenueChart({
  data,
  loading = false,
  dateRange = "30days",
  daily,
}: RevenueChartProps) {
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
            <Loader2 className="w-8 h-8 text-brand-harbour-500 animate-spin mx-auto" />
            <p
              className={cn("text-sm", "text-muted-foreground")}
            >
              Loading chart...
            </p>
          </div>
        </div>
      </div>
    );
  }

  if (!data || data.length === 0) {
    return (
      <div
        className={cn(
          "p-6 rounded-lg border",
          "border-neutral-200 dark:border-slate-700/60",
          "bg-white dark:bg-slate-900/50",
        )}
      >
        <h3
          className={cn(
            "font-semibold mb-4",
            "text-foreground",
          )}
        >
          Revenue Trend
        </h3>
        <div
          className={cn(
            "flex items-center justify-center h-[300px]",
            "text-muted-foreground",
          )}
        >
          No data available for selected period
        </div>
      </div>
    );
  }

  const pricesHidden = data.every((d) => d.revenue === null);
  const hasReports = data[0]?.reports !== undefined;

  return (
    <div
      className={cn(
        "p-6 rounded-lg border",
        "border-neutral-200 dark:border-slate-700/60",
        "bg-white dark:bg-slate-900/50",
      )}
    >
      <div className="flex items-center justify-between mb-4">
        <h3
          className={cn(
            "font-semibold text-lg",
            "text-foreground",
          )}
        >
          {pricesHidden ? "Report Trend" : "Revenue Trend"}
        </h3>
        <span className={cn("text-xs", "text-muted-foreground")}>
          {dateRange}
        </span>
      </div>

      <ResponsiveContainer width="100%" height={400}>
        <ComposedChart data={data}>
          <defs>
            <linearGradient id="colorRevenueTrend" x1="0" y1="0" x2="0" y2="1">
              <stop offset="5%" stopColor={REVENUE_COLOUR} stopOpacity={0.8} />
              <stop offset="95%" stopColor={REVENUE_COLOUR} stopOpacity={0} />
            </linearGradient>
          </defs>
          <CartesianGrid
            strokeDasharray="3 3"
            className="stroke-border"
          />
          <XAxis
            dataKey="date"
            className="text-muted-foreground"
            style={{ fontSize: "12px" }}
            angle={data.length > 10 ? -45 : 0}
            textAnchor={data.length > 10 ? "end" : "middle"}
            height={data.length > 10 ? 80 : 30}
          />
          {!pricesHidden && (
            <YAxis
              className="text-muted-foreground"
              style={{ fontSize: "12px" }}
            />
          )}
          <TooltipAny
            contentStyle={CHART_TOOLTIP_STYLE}
            className=""
            formatter={(value: any, name: any) => [
              name === "Revenue" ? `$${Number(value).toLocaleString()}` : value,
              name,
            ]}
          />
          <Legend />
          {!pricesHidden && (
            <Area
              type="monotone"
              dataKey="revenue"
              stroke={REVENUE_COLOUR}
              fillOpacity={1}
              fill="url(#colorRevenueTrend)"
              name="Revenue"
            />
          )}
          {hasReports && (
            <Bar
              dataKey="reports"
              fill={REPORTS_COLOUR}
              name="Reports"
              opacity={0.6}
              yAxisId="right"
            />
          )}
          {hasReports && (
            <YAxis
              yAxisId="right"
              className="text-muted-foreground"
              style={{ fontSize: "12px" }}
            />
          )}
        </ComposedChart>
      </ResponsiveContainer>

      {/* Stats below chart */}
      {!pricesHidden && (
      <div
        className={cn(
          "grid grid-cols-3 gap-4 mt-6 pt-6 border-t",
          "border-neutral-200 dark:border-slate-700/60",
        )}
      >
        <div>
          <p
            className={cn(
              "text-xs mb-1",
              "text-muted-foreground",
            )}
          >
            Total Revenue
          </p>
          <p
            className={cn(
              "text-lg font-semibold",
              "text-foreground",
            )}
          >
            $
            {Math.round(
              data.reduce((sum, d) => sum + (d.revenue ?? 0), 0),
            ).toLocaleString()}
          </p>
        </div>
        <div>
          <p
            className={cn(
              "text-xs mb-1",
              "text-muted-foreground",
            )}
          >
            Average Daily
          </p>
          <p
            className={cn(
              "text-lg font-semibold",
              "text-foreground",
            )}
          >
            {daily?.average.revenue == null
              ? "-"
              : `$${daily.average.revenue.toLocaleString()}`}
          </p>
        </div>
        <div>
          <p
            className={cn(
              "text-xs mb-1",
              "text-muted-foreground",
            )}
          >
            Highest Day
          </p>
          <p
            className={cn(
              "text-lg font-semibold",
              "text-foreground",
            )}
          >
            {daily?.highest.revenue == null
              ? "-"
              : `$${daily.highest.revenue.toLocaleString()}`}
          </p>
        </div>
      </div>
      )}
    </div>
  );
}
