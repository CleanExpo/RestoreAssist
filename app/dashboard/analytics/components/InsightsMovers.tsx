"use client";

import { TrendingUp, Clock, Zap, Loader2, Target } from "lucide-react";
import { cn } from "@/lib/utils";
import { shownHours } from "@/lib/analytics/report-period";

interface TopGrowingClient {
  name: string;
  /** Null for a reader who may not see prices. */
  currentRevenue: number | null;
  currentReports: number;
  revenueChangePct: number | null;
  reportChangePct: number;
  /** Nothing in the period before, so there is no percentage. */
  isNew?: boolean;
}

interface HazardTurnaround {
  hazard: string;
  avgHours: number;
  count: number;
}

/** One decimal, and never "0%" for something that moved. */
const change = (pct: number) => {
  const size = Math.abs(pct);
  const shown = size > 0 && size < 0.1 ? "<0.1" : (Math.round(size * 10) / 10).toLocaleString("en-AU");
  return `${pct > 0 ? "+" : pct < 0 ? "-" : ""}${shown}%`;
};

const jobs = (count: number) => `${count} job${count === 1 ? "" : "s"}`;

interface InsightsMoversProps {
  topGrowingClients: TopGrowingClient[];
  slowestHazards: HazardTurnaround[];
  fastestHazards: HazardTurnaround[];
  loading?: boolean;
}

export default function InsightsMovers({
  topGrowingClients = [],
  slowestHazards = [],
  fastestHazards = [],
  loading = false,
}: InsightsMoversProps) {
  if (loading) {
    return (
      <div
        className={cn(
          "p-6 rounded-2xl border",
          "border-neutral-200 dark:border-slate-700/60",
          "bg-white dark:bg-slate-900/50",
        )}
      >
        <div className="h-[320px] flex items-center justify-center">
          <Loader2 className="w-8 h-8 text-brand-harbour-500 animate-spin" />
        </div>
      </div>
    );
  }

  const hasData =
    topGrowingClients.length > 0 ||
    slowestHazards.length > 0 ||
    fastestHazards.length > 0;
  if (!hasData) {
    return (
      <div
        className={cn(
          "p-6 rounded-2xl border",
          "border-neutral-200 dark:border-slate-700/60",
          "bg-white dark:bg-slate-900/50",
        )}
      >
        <div className="flex items-center gap-3 mb-4">
          <Target className="w-5 h-5 text-destructive" />
          <h3
            className={cn(
              "text-lg font-semibold",
              "text-foreground",
            )}
          >
            Top Movers & Turnaround
          </h3>
        </div>
        <p className={cn("text-sm", "text-muted-foreground")}>
          No growth or turnaround data for this period. More reports will
          surface top growing clients and hazard turnaround times.
        </p>
      </div>
    );
  }

  return (
    <div
      className={cn(
        "p-6 rounded-2xl border",
        "border-neutral-200 dark:border-slate-700/60",
        "bg-white dark:bg-slate-900/50",
        "hover:border-rose-500/30",
      )}
    >
      <div className="flex items-center gap-3 mb-6">
        <Target className="w-5 h-5 text-destructive" />
        <h3
          className={cn(
            "text-lg font-semibold",
            "text-foreground",
          )}
        >
          Top Movers & Turnaround
        </h3>
      </div>
      <div className="grid md:grid-cols-3 gap-6">
        {/* Top growing clients */}
        <div>
          <div className="flex items-center gap-2 mb-3">
            <TrendingUp className="w-4 h-4 text-success" />
            <span
              className={cn(
                "text-sm font-medium",
                "text-foreground/90",
              )}
            >
              Top growing clients
            </span>
          </div>
          <ul className="space-y-2">
            {topGrowingClients.slice(0, 5).map((c, i) => (
              <li
                key={i}
                className={cn(
                  "flex items-center justify-between text-sm py-1.5 px-2 rounded-lg",
                  "bg-muted/40",
                )}
              >
                <span
                  className={cn(
                    "font-medium truncate max-w-[140px]",
                    "text-neutral-800 dark:text-slate-200",
                  )}
                  title={c.name}
                >
                  {c.name}
                </span>
                <span
                  className={cn(
                    "font-semibold shrink-0",
                    (c.revenueChangePct ?? c.reportChangePct) >= 0
                      ? "text-success"
                      : "text-destructive",
                  )}
                >
                  {c.isNew
                    ? "New"
                    : c.revenueChangePct != null
                    ? change(c.revenueChangePct)
                    : `${change(c.reportChangePct)} reports`}
                </span>
              </li>
            ))}
          </ul>
          {topGrowingClients.length === 0 && (
            <p
              className={cn("text-xs", "text-muted-foreground")}
            >
              No client growth data
            </p>
          )}
        </div>
        {/* Slowest turnaround */}
        <div>
          <div className="flex items-center gap-2 mb-3">
            <Clock className="w-4 h-4 text-amber-500" />
            <span
              className={cn(
                "text-sm font-medium",
                "text-foreground/90",
              )}
            >
              Slowest turnaround
            </span>
          </div>
          <ul className="space-y-2">
            {slowestHazards.slice(0, 5).map((h, i) => (
              <li
                key={i}
                className={cn(
                  "flex items-center justify-between text-sm py-1.5 px-2 rounded-lg",
                  "bg-muted/40",
                )}
              >
                <span
                  className={cn(
                    "font-medium",
                    "text-neutral-800 dark:text-slate-200",
                  )}
                >
                  {h.hazard}
                  <span className="ml-1 text-xs text-muted-foreground">
                    ({jobs(h.count)})
                  </span>
                </span>
                <span className="text-amber-500 font-semibold">
                  {shownHours(h.avgHours)}h
                </span>
              </li>
            ))}
          </ul>
          {slowestHazards.length === 0 && (
            <p
              className={cn("text-xs", "text-muted-foreground")}
            >
              No finished jobs with a turnaround time in this period
            </p>
          )}
        </div>
        {/* Fastest turnaround */}
        <div>
          <div className="flex items-center gap-2 mb-3">
            <Zap className="w-4 h-4 text-brand-harbour-500" />
            <span
              className={cn(
                "text-sm font-medium",
                "text-foreground/90",
              )}
            >
              Fastest turnaround
            </span>
          </div>
          <ul className="space-y-2">
            {fastestHazards.slice(0, 5).map((h, i) => (
              <li
                key={i}
                className={cn(
                  "flex items-center justify-between text-sm py-1.5 px-2 rounded-lg",
                  "bg-muted/40",
                )}
              >
                <span
                  className={cn(
                    "font-medium",
                    "text-neutral-800 dark:text-slate-200",
                  )}
                >
                  {h.hazard}
                  <span className="ml-1 text-xs text-muted-foreground">
                    ({jobs(h.count)})
                  </span>
                </span>
                <span className="text-brand-harbour-500 font-semibold">
                  {shownHours(h.avgHours)}h
                </span>
              </li>
            ))}
          </ul>
          {fastestHazards.length === 0 && (
            <p
              className={cn("text-xs", "text-muted-foreground")}
            >
              No finished jobs with a turnaround time in this period
            </p>
          )}
        </div>
      </div>
    </div>
  );
}
