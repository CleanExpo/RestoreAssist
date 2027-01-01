"use client";

import {
  BarChart,
  Bar,
  XAxis,
  YAxis,
  CartesianGrid,
  Tooltip,
  ResponsiveContainer,
  Cell,
} from "recharts";
import { Loader2, GitBranch } from "lucide-react";
import { cn } from "@/lib/utils";
import { shortMoney } from "@/lib/analytics/report-period";
import { CHART_TOOLTIP_STYLE, colourForKey } from "@/lib/charts/palette";
import { EmptyState } from "@/components/EmptyState";

interface StatusItem {
  status: string;
  count: number;
  /** Null for a reader who may not see prices. */
  revenue: number | null;
}

interface StatusPipelineProps {
  data: StatusItem[];
  loading?: boolean;
}

// Each status keeps a fixed slot in pipeline order, so adjacent bars are
// adjacent slots (a validated pair). Archived, and any status not listed,
// fold to neutral.
const STATUS_ORDER = ["DRAFT", "PENDING", "APPROVED", "COMPLETED"] as const;

const statusLabels: Record<string, string> = {
  DRAFT: "Draft",
  PENDING: "Pending",
  APPROVED: "Approved",
  COMPLETED: "Completed",
  ARCHIVED: "Archived",
};

export default function StatusPipeline({
  data,
  loading = false,
}: StatusPipelineProps) {
  if (loading) {
    return (
      <div
        className={cn(
          "p-6 rounded-2xl border",
          "border-neutral-200 dark:border-slate-700/60",
          "bg-white dark:bg-slate-900/50",
        )}
      >
        <div className="h-[280px] flex items-center justify-center">
          <Loader2 className="w-8 h-8 text-brand-harbour-500 animate-spin" />
        </div>
      </div>
    );
  }

  if (!data || data.length === 0) {
    return (
      <div
        className={cn(
          "p-6 rounded-2xl border",
          "border-neutral-200 dark:border-slate-700/60",
          "bg-white dark:bg-slate-900/50",
        )}
      >
        <div className="flex items-center gap-3 mb-4">
          <GitBranch className="w-5 h-5 text-violet-500" />
          <h3
            className={cn(
              "text-lg font-semibold",
              "text-foreground",
            )}
          >
            Report Pipeline
          </h3>
        </div>
        <EmptyState
          icon={<GitBranch className="h-8 w-8" />}
          title="No status data yet"
          description="There are no reports in the pipeline for this period."
        />
      </div>
    );
  }

  const chartData = data.map((d) => ({
    name: statusLabels[d.status] || d.status,
    count: d.count,
    revenue: d.revenue,
    fill: colourForKey(STATUS_ORDER, d.status),
  }));

  return (
    <div
      className={cn(
        "p-6 rounded-2xl border",
        "border-neutral-200 dark:border-slate-700/60",
        "bg-white dark:bg-slate-900/50",
        "hover:border-violet-500/30",
      )}
    >
      <div className="flex items-center justify-between mb-6">
        <div className="flex items-center gap-3">
          <GitBranch className="w-5 h-5 text-violet-500" />
          <h3
            className={cn(
              "text-lg font-semibold",
              "text-foreground",
            )}
          >
            Report Pipeline
          </h3>
        </div>
        <span className={cn("text-xs", "text-muted-foreground")}>
          By status
        </span>
      </div>
      <ResponsiveContainer width="100%" height={260}>
        <BarChart
          data={chartData}
          layout="vertical"
          margin={{ left: 8, right: 16 }}
        >
          <CartesianGrid
            strokeDasharray="3 3"
            className="stroke-neutral-200 dark:stroke-slate-700"
            horizontal={false}
          />
          <XAxis
            type="number"
            className="text-muted-foreground"
            style={{ fontSize: "12px" }}
          />
          <YAxis
            type="category"
            dataKey="name"
            width={72}
            className="text-muted-foreground"
            style={{ fontSize: "12px" }}
          />
          <Tooltip
            contentStyle={CHART_TOOLTIP_STYLE}
            formatter={
              ((
                value: number,
                _name: string,
                props: { payload?: { count?: number; revenue?: number | null } },
              ) => [
                props?.payload?.revenue == null
                  ? `${value} reports`
                  : `${value} reports · $${props.payload.revenue.toLocaleString()}`,
                props?.payload?.revenue == null ? "Count" : "Count · Revenue",
              ]) as any
            }
            labelFormatter={(label) => `Status: ${label}`}
          />
          <Bar
            dataKey="count"
            name="count"
            radius={[0, 4, 4, 0]}
            minPointSize={8}
          >
            {chartData.map((entry, index) => (
              <Cell key={`cell-${index}`} fill={entry.fill} />
            ))}
          </Bar>
        </BarChart>
      </ResponsiveContainer>
      <div
        className={cn(
          "mt-4 pt-4 border-t flex flex-wrap gap-3",
          "border-neutral-200 dark:border-slate-700/60",
        )}
      >
        {chartData.map((d) => (
          <div key={d.name} className="flex items-center gap-2">
            <div
              className="w-2.5 h-2.5 rounded-full"
              style={{ backgroundColor: d.fill }}
            />
            <span
              className={cn("text-xs", "text-muted-foreground")}
            >
              {d.name}: {d.count}
              {d.revenue != null && ` · ${shortMoney(d.revenue)}`}
            </span>
          </div>
        ))}
      </div>
    </div>
  );
}
