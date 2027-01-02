"use client";

import { ArrowRight, TrendingUp, TrendingDown, Minus } from "lucide-react";
import { cn } from "@/lib/utils";
import { shortMoney } from "@/lib/analytics/report-period";

interface PeriodComparisonData {
  // Revenue is null for a reader who may not see prices.
  current: { reports: number; revenue: number | null };
  previous: { reports: number; revenue: number | null };
  changes: { reports: string; revenue: string | null };
}

interface PeriodComparisonProps {
  data: PeriodComparisonData | null;
  currentLabel?: string;
  previousLabel?: string;
  loading?: boolean;
}

export default function PeriodComparison({
  data,
  currentLabel = "This period",
  previousLabel = "Previous period",
  loading = false,
}: PeriodComparisonProps) {
  if (loading) {
    return (
      <div
        className={cn(
          "p-6 rounded-2xl border animate-pulse",
          "border-neutral-200 dark:border-slate-700/60",
          "bg-white dark:bg-slate-900/50",
        )}
      >
        <div
          className={cn(
            "h-5 rounded w-1/3 mb-6",
            "bg-muted",
          )}
        />
        <div className="grid grid-cols-3 gap-4">
          {[1, 2, 3].map((i) => (
            <div
              key={i}
              className={cn("h-16 rounded", "bg-muted")}
            />
          ))}
        </div>
      </div>
    );
  }

  if (!data) {
    return (
      <div
        className={cn(
          "p-6 rounded-2xl border",
          "border-neutral-200 dark:border-slate-700/60",
          "bg-white dark:bg-slate-900/50",
        )}
      >
        <h3
          className={cn(
            "text-lg font-semibold mb-4",
            "text-foreground",
          )}
        >
          Period comparison
        </h3>
        <p className={cn("text-sm", "text-muted-foreground")}>
          No comparison data available.
        </p>
      </div>
    );
  }

  const revenueChange = data.changes.revenue;
  const reportsChange = data.changes.reports;
  const revenueUp = !!revenueChange?.startsWith("+") && revenueChange !== "+0%";
  const revenueDown = !!revenueChange?.startsWith("-");
  const reportsUp = reportsChange.startsWith("+") && reportsChange !== "+0%";
  const reportsDown = reportsChange.startsWith("-");

  return (
    <div
      className={cn(
        "p-6 rounded-2xl border",
        "border-neutral-200 dark:border-slate-700/60",
        "bg-white dark:bg-slate-900/50",
        "hover:border-amber-500/30",
      )}
    >
      <h3
        className={cn(
          "text-lg font-semibold mb-6",
          "text-foreground",
        )}
      >
        Period comparison
      </h3>
      <div className="grid grid-cols-3 gap-4 items-center">
        <div
          className={cn(
            "rounded-xl p-4",
            "bg-muted",
          )}
        >
          <p
            className={cn(
              "text-xs mb-1",
              "text-muted-foreground",
            )}
          >
            {previousLabel}
          </p>
          <p
            className={cn(
              "text-xl font-bold",
              "text-foreground",
            )}
          >
            {data.previous.reports}
          </p>
          <p className={cn("text-xs", "text-muted-foreground")}>
            reports
          </p>
          {data.previous.revenue != null && (
            <p
              className={cn(
                "text-sm font-semibold mt-1",
                "text-foreground/90",
              )}
            >
              {shortMoney(data.previous.revenue)}
            </p>
          )}
        </div>
        <div className="flex flex-col items-center justify-center gap-2">
          <ArrowRight className="w-5 h-5 text-amber-500" />
          <div className="flex flex-col items-center gap-1">
            <span
              className={cn(
                "text-xs font-medium",
                reportsUp
                  ? "text-success"
                  : reportsDown
                    ? "text-destructive"
                    : "text-neutral-500",
              )}
            >
              {reportsChange} reports
            </span>
            {revenueChange != null && (
              <span
                className={cn(
                  "text-xs font-medium",
                  revenueUp
                    ? "text-success"
                    : revenueDown
                      ? "text-destructive"
                      : "text-neutral-500",
                )}
              >
                {revenueChange} revenue
              </span>
            )}
          </div>
        </div>
        <div
          className={cn(
            "rounded-xl p-4",
            "bg-amber-500/10 dark:bg-amber-500/20 border border-amber-500/30",
          )}
        >
          <p
            className={cn(
              "text-xs mb-1",
              "text-muted-foreground",
            )}
          >
            {currentLabel}
          </p>
          <p
            className={cn(
              "text-xl font-bold",
              "text-foreground",
            )}
          >
            {data.current.reports}
          </p>
          <p className={cn("text-xs", "text-muted-foreground")}>
            reports
          </p>
          {data.current.revenue != null && (
            <p
              className={cn(
                "text-sm font-semibold mt-1",
                "text-amber-600 dark:text-amber-400",
              )}
            >
              {shortMoney(data.current.revenue)}
            </p>
          )}
        </div>
      </div>
      <div
        className={cn(
          "mt-4 pt-4 border-t flex justify-center gap-6",
          "border-neutral-200 dark:border-slate-700/60",
        )}
      >
        <div className="flex items-center gap-2">
          {reportsUp ? (
            <TrendingUp className="w-4 h-4 text-success" />
          ) : reportsDown ? (
            <TrendingDown className="w-4 h-4 text-destructive" />
          ) : (
            <Minus className="w-4 h-4 text-neutral-500" />
          )}
          <span
            className={cn("text-sm", "text-muted-foreground")}
          >
            Reports {data.changes.reports}
          </span>
        </div>
        {revenueChange != null && (
          <div className="flex items-center gap-2">
            {revenueUp ? (
              <TrendingUp className="w-4 h-4 text-success" />
            ) : revenueDown ? (
              <TrendingDown className="w-4 h-4 text-destructive" />
            ) : (
              <Minus className="w-4 h-4 text-neutral-500" />
            )}
            <span
              className={cn("text-sm", "text-muted-foreground")}
            >
              Revenue {data.changes.revenue}
            </span>
          </div>
        )}
      </div>
    </div>
  );
}
