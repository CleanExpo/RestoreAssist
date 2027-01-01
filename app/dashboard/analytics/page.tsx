"use client";

import { useState, useEffect, useMemo, useCallback, useRef } from "react";
import Link from "next/link";
import {
  Loader2,
  TrendingUp,
  TrendingDown,
  Minus,
  Clock,
  DollarSign,
  FileText,
  BarChart3,
  Activity,
  Zap,
  UserCog,
  Wrench,
} from "lucide-react";
import {
  BarChart,
  Bar,
  XAxis,
  YAxis,
  CartesianGrid,
  Tooltip,
  ResponsiveContainer,
  Legend,
  Area,
  AreaChart,
} from "recharts";
import toast from "react-hot-toast";
import { cn } from "@/lib/utils";
import type { ComponentProps, ComponentType } from "react";
import { Skeleton } from "@/components/ui/skeleton";
import { Button } from "@/components/ui/button";
import {
  DashboardPanel,
  DashboardPanelHeader,
} from "../components/DashboardPanel";
import { DashboardListPageHeader } from "@/app/dashboard/components/DashboardListPageHeader";
import { DashboardPageFrame } from "@/app/dashboard/components/DashboardPageFrame";
import { ADVANCED_WORKSPACE_EYEBROW } from "@/lib/dashboard/simple-dashboard-theme";
import { workspaceHubLinks } from "@/lib/dashboard/workspace-secondary-links";

// RA-1209: Recharts `Tooltip` props don't type `className`, though the
// underlying div accepts it. Narrow typed escape hatch replaces the
// previous `as any` — still type-checks all other props.
type TooltipWithClassProps = ComponentProps<typeof Tooltip> & {
  className?: string;
};
const TooltipAny = Tooltip as unknown as ComponentType<TooltipWithClassProps>;

import { useSession } from "next-auth/react";
import AnalyticsFilters, {
  AnalyticsFiltersValue as AnalyticsFiltersType,
} from "./components/AnalyticsFilters";
import KPICards from "./components/KPICards";
import RevenueChart from "./components/RevenueChart";
import DamageTypesChart from "./components/DamageTypesChart";
import RevenueProjection from "./components/RevenueProjection";
import TopClientsTable from "./components/TopClientsTable";
import CompletionMetrics from "./components/CompletionMetrics";
import MonthlyVolumeChart from "./components/MonthlyVolumeChart";
import BillingOverview from "./components/BillingOverview";
import ActivityFeed from "./components/ActivityFeed";
import ExecutiveSummary from "./components/ExecutiveSummary";
import StatusPipeline from "./components/StatusPipeline";
import ActivityByDay from "./components/ActivityByDay";
import PeriodComparison from "./components/PeriodComparison";
import InsightsMovers from "./components/InsightsMovers";
import AINarrativeCard from "./components/AINarrativeCard";
import { analyticsQuery, fullMoney, leaders, listed, periodLabel, reportPeriod, shortMoney, shownHours } from "@/lib/analytics/report-period";
import { useIsPlatformOperator } from "@/app/dashboard/PlatformOperatorContext";
import {
  CHART_ACCENT,
  CHART_SERIES,
  CHART_TOOLTIP_STYLE,
} from "@/lib/charts/palette";

// Revenue and reports are two entities: each keeps its slot whichever one
// the toggle shows (colour follows the entity, never its rank).
const REVENUE_COLOUR = CHART_SERIES[0];
const REPORTS_COLOUR = CHART_SERIES[1];

/** How many times the page loads again by itself while reports are changing. */
const MOST_RELOADS = 2;

/** How long the page waits for a card it can do without. */
const CARD_DEADLINE_MS = 15_000;

/** How long it waits for the main figures before it says they couldn't be loaded. */
const MAIN_DEADLINE_MS = 45_000;

/** The figures of an answer that came, or null. One card's answer going missing takes only that card. */
const figuresIn = async (answer: Promise<Response>) => {
  try {
    const res = await answer;
    return res.ok ? await res.json() : null;
  } catch {
    return null;
  }
};

interface AnalyticsData {
  /** What the figures were read from: cards that agree carry the same stamp. */
  asOf?: string;
  kpis: {
    totalReports: { value: number; change: string };
    totalRevenue: { value: number; formatted: string; change: string } | null;
    avgReportValue: { value: number; formatted: string; change: string } | null;
    avgCompletion: { value: number | null; formatted: string; change: string; note?: string };
  };
  period?: { from: string; to: string };
  /** What the figures were read from, for the export to be checked against. */
  version?: string;
  daily?: ComponentProps<typeof RevenueChart>["daily"];
  reportTrendData: Array<{ date: string; reports: number; revenue: number }>;
  hazardDistribution: Array<{ name: string; value: number; color: string }>;
  insuranceTypeData: Array<{ type: string; count: number }>;
  statePerformance: Array<{ state: string; reports: number; value?: number }>;
  turnaroundTime: Array<{ hazard: string; hours: number; count: number }>;
  // RA-8494: every revenue below is null for a user who may not see prices.
  topClients: Array<{ name: string; reports: number; revenue: number | null }>;
  statusDistribution?: Array<{
    status: string;
    count: number;
    revenue: number | null;
  }>;
  byDayOfWeek?: Array<{
    day: string;
    dayNumber: number;
    reports: number;
    revenue: number | null;
  }>;
  periodComparison?: {
    current: { reports: number; revenue: number | null };
    previous: { reports: number; revenue: number | null };
    changes: { reports: string; revenue: string | null };
  } | null;
}

interface InsightsData {
  summary: string;
  periodComparison?: {
    currentReports: number;
    previousReports: number;
    currentRevenue: number;
    previousRevenue: number;
    revenueChangePct: number | null;
    reportChangePct: number | null;
  };
  topHazard?: { name: string; count: number };
  topGrowingClients?: Array<{
    name: string;
    currentRevenue: number | null;
    currentReports: number;
    revenueChangePct: number | null;
    reportChangePct: number;
    isNew?: boolean;
  }>;
  slowestHazards?: Array<{ hazard: string; avgHours: number; count: number }>;
  fastestHazards?: Array<{ hazard: string; avgHours: number; count: number }>;
}

interface ProjectionData {
  historical: Array<{ date: string; revenue: number }>;
  observedDays: number;
  projected: Array<{ date: string; revenue: number; isProjected: boolean }>;
  projectedTotals: { days30: number; days60: number; days90: number };
  trend: "improving" | "stable" | "declining";
}

interface CompletionData {
  overall: {
    avgDays: number;
    medianDays: number;
    p95Days: number;
    totalReports: number;
    completedReports?: number;
    completionRate?: number;
  };
  byHazardType: Array<{ hazardType: string; avgDays: number; count: number }>;
  timeSeries: Array<{ date: string; avgCompletionDays: number }>;
  trend: "improving" | "stable" | "declining";
}

interface ActivityFeedData {
  activities: Array<{
    id: string;
    type: "created" | "updated" | "completed";
    description: string;
    timestamp: string;
    user: { id: string; name: string | null; email: string; role: string };
    report: { id: string; title: string; clientName: string; status: string };
  }>;
  /** False when it lists one person's activity. */
  wholeBusiness: boolean;
  total: number;
}

/** Stands where a card would be when its figures didn't come. */
function NotLoaded({ what, onRetry }: { what: string; onRetry: () => void }) {
  return (
    <DashboardPanel>
      <div className="flex flex-wrap items-center justify-between gap-3">
        <p className="text-sm text-muted-foreground">{what} couldn&apos;t be loaded.</p>
        <Button type="button" variant="outline" size="sm" onClick={onRetry}>
          Retry
        </Button>
      </div>
    </DashboardPanel>
  );
}

/**
 * Starts afresh whenever the person signed in, their role or their business
 * changes. Nothing loaded for one reader stays on the page for the next.
 */
export default function AnalyticsPage() {
  const { data: session, status } = useSession();
  if (status === "loading") {
    return (
      <DashboardPageFrame className="w-full space-y-6 pb-10 pt-2">
        <Skeleton className="h-48 w-full" aria-label="Loading analytics" />
      </DashboardPageFrame>
    );
  }
  const { id, role, organizationId } = session?.user ?? {};
  return <AnalyticsForReader key={JSON.stringify([id, role, organizationId])} />;
}

function AnalyticsForReader() {
  const { data: session } = useSession();
  const [filters, setFilters] = useState<AnalyticsFiltersType>({
    dateRange: "30days",
  });
  const [data, setData] = useState<AnalyticsData | null>(null);
  // What the figures on the page were asked for, which is what an export repeats.
  const [answered, setAnswered] = useState<Record<string, string>>({});
  const [projectionData, setProjectionData] = useState<ProjectionData | null>(
    null,
  );
  const [projectionUnavailable, setProjectionUnavailable] = useState(false);
  const [completionData, setCompletionData] = useState<CompletionData | null>(
    null,
  );
  const [activityFeedData, setActivityFeedData] =
    useState<ActivityFeedData | null>(null);
  const [insightsData, setInsightsData] = useState<InsightsData | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  // Set when reports kept changing while the cards were read.
  const [unsettled, setUnsettled] = useState(false);
  const reloads = useRef(0);
  const loadAgain = useCallback(() => setFilters((f) => ({ ...f })), []);
  // Two cards load by themselves, once the rest of the page has. One that read
  // newer reports than the page shows has the page read again.
  const pageAsOf = useRef<string | undefined>(undefined);
  const onAsOf = useCallback(
    (asOf: string | undefined) => {
      if (!asOf || !pageAsOf.current || asOf === pageAsOf.current) return;
      if (reloads.current >= MOST_RELOADS) {
        setUnsettled(true);
        return;
      }
      reloads.current += 1;
      loadAgain();
    },
    [loadAgain],
  );
  const [chosenMetric, setSelectedMetric] = useState<"revenue" | "reports">(
    "revenue",
  );
  const [selectedMember, setSelectedMember] = useState<{
    id: string;
    name: string | null;
    email: string;
    role: string;
  } | null>(null);
  // Billing totals cover every business, so only RestoreAssist staff ask.
  const isPlatformOperator = useIsPlatformOperator();

  // Fetch selected member info when userId filter changes (for Admin and Manager)
  useEffect(() => {
    let current = true;
    const isAdmin = session?.user?.role === "ADMIN";
    const isManager = session?.user?.role === "MANAGER";

    if (filters.userId && (isAdmin || isManager)) {
      const fetchMemberInfo = async () => {
        try {
          const res = await fetch("/api/team/members");
          if (res.ok) {
            const json = await res.json();
            if (!current) return;
            let members = json.members || [];

            // Manager can only see Technicians
            if (isManager) {
              members = members.filter((m: any) => m.role === "USER");
            }

            const member = members.find((m: any) => m.id === filters.userId);
            if (member) {
              setSelectedMember(member);
            } else {
              setSelectedMember(null);
            }
          }
        } catch (err) {
          if (!current) return;
          console.error("Failed to fetch member info:", err);
          setSelectedMember(null);
        }
      };
      fetchMemberInfo();
    } else {
      setSelectedMember(null);
    }
    return () => {
      current = false;
    };
  }, [filters.userId, session?.user?.role]);

  // Calculate additional insights
  const insights = useMemo(() => {
    if (!data) return null;

    const totalReports = data.kpis.totalReports.value;
    // RA-8494: money KPIs are null for a user who may not see prices.
    const totalRevenue = data.kpis.totalRevenue?.value ?? null;
    const avgValue = data.kpis.avgReportValue?.value ?? null;

    // The same words as the cards below, so the two always agree.
    const growth = data.kpis.totalRevenue?.change ?? data.kpis.totalReports.change;

    // Calculate efficiency metrics
    const avgCompletionHours = data.kpis.avgCompletion.value;
    const efficiencyScore =
      avgCompletionHours !== null && avgCompletionHours > 0
        ? Math.round(Math.min(100, (168 / avgCompletionHours) * 100))
        : null; // 168 hours = 1 week. None finished: nothing to score.

    return {
      efficiencyScore,
      avgValuePerReport: avgValue,
      totalValue: totalRevenue,
      reportCount: totalReports,
      growth,
      growing: growth.startsWith("+") || growth === "New",
      shrinking: growth.startsWith("-") || growth === "Below zero",
      topHazard: listed(leaders(data.hazardDistribution).names) || "N/A",
      topHazardCount: leaders(data.hazardDistribution).count,
      topHazardShared: leaders(data.hazardDistribution).names.length > 1,
    };
  }, [data]);

  // RA-8494: a user who may not see prices gets null money figures; the
  // trend then shows report counts, never an empty revenue line.
  const moneyWithheld = data != null && data.kpis?.totalRevenue == null;
  const selectedMetric = moneyWithheld ? "reports" : chosenMetric;

  // RA-1207: empty when API returns zeros (not only when `data` is null)
  const isEmpty =
    !data ||
    (data.kpis?.totalReports?.value ?? 0) === 0 ||
    ((data.reportTrendData?.length ?? 0) === 0 &&
      (data.statePerformance?.length ?? 0) === 0);
  // A quiet period after a busy one is a fall to show, not an empty account.
  const hadReportsBefore = (data?.periodComparison?.previous.reports ?? 0) > 0;

  const isFiltered = Boolean(filters.userId || filters.hazardType || filters.status);

  // Every card and the export answer for the same period, person and filters.
  // The forecast and the monthly card have windows of their own. They follow the
  // person, hazard and status, and are asked for no dates they wouldn't use, only
  // the moment the rest of the page is read at: past midnight, or a report later,
  // they would otherwise answer for another day.
  const { query, ownWindow } = useMemo(() => {
    const now = new Date();
    const query = analyticsQuery(filters, now);
    const { dateRange: _range, from: _from, to: _to, ...rest } = query;
    return { query, ownWindow: { ...rest, now: now.toISOString() } };
  }, [filters]);

  // Fetch analytics data
  useEffect(() => {
    // A slower answer to an earlier choice must not replace this one's.
    let current = true;
    const unwanted = new AbortController();
    pageAsOf.current = undefined;
    const fetchAnalytics = async () => {
      try {
        setLoading(true);
        setError(null);

        const load = async (
          path: string,
          extra: Record<string, string> = {},
          asked = query,
          signal = unwanted.signal,
        ) => {
          const url = new URL(path, window.location.origin);
          for (const [name, value] of Object.entries({ ...asked, ...extra })) {
            url.searchParams.set(name, value);
          }
          return figuresIn(fetch(url, { signal }));
        };
        // A card that doesn't answer is shown as missing. It doesn't keep the
        // rest of the page from the reader.
        const within = async (deadline: number, ...[path, extra, asked]: Parameters<typeof load>) => {
          const late = new AbortController();
          const giveUp = () => late.abort();
          const timer = setTimeout(giveUp, deadline);
          unwanted.signal.addEventListener("abort", giveUp);
          const nothing = new Promise<null>((done) => late.signal.addEventListener("abort", () => done(null)));
          try {
            return await Promise.race([load(path, extra, asked, late.signal), nothing]);
          } finally {
            clearTimeout(timer);
            unwanted.signal.removeEventListener("abort", giveUp);
          }
        };

        const card = (...asked: Parameters<typeof load>) => within(CARD_DEADLINE_MS, ...asked);

        // The cards are read one by one. If a report changed between two of
        // them they would disagree, so they are all read again.
        for (;;) {
          const [main, projections, completion, activityFeed, movers] = await Promise.all([
            within(MAIN_DEADLINE_MS, "/api/analytics"),
            card("/api/analytics/revenue-projections", { days: "90" }, ownWindow),
            card("/api/analytics/completion-metrics"),
            card("/api/analytics/activity-feed", { limit: "50" }),
            card("/api/analytics/insights"),
          ]);
          if (!current) return;
          if (!main) throw new Error("Failed to load analytics");

          const stamps = [main, projections, completion, activityFeed, movers].flatMap(
            (answer) => answer?.asOf ?? [],
          );
          const agree = new Set(stamps).size < 2;
          if (!agree && reloads.current < MOST_RELOADS) {
            reloads.current += 1;
            continue;
          }
          setUnsettled(!agree);
          setData(main);
          setAnswered(query);
          setProjectionData(projections);
          setProjectionUnavailable(!projections);
          setCompletionData(completion);
          setActivityFeedData(activityFeed);
          setInsightsData(movers);
          pageAsOf.current = agree ? main?.asOf : undefined;
          break;
        }
      } catch (err) {
        if (!current) return;
        console.error("Error fetching analytics:", err);
        // RA-8084: the previous filter's numbers are not this filter's result.
        setData(null);
        setError(
          err instanceof Error ? err.message : "Failed to load analytics",
        );
        toast.error("Error loading analytics");
      } finally {
        if (current) setLoading(false);
      }
    };

    fetchAnalytics();
    return () => {
      current = false;
      unwanted.abort();
    };
  }, [query, ownWindow]);

  const reload = () => {
    reloads.current = 0;
    loadAgain();
  };
  const choose = (chosen: AnalyticsFiltersType) => {
    reloads.current = 0;
    setFilters(chosen);
  };

  // This page is taken down when the reader changes. An export they started goes
  // with it: the file is never handed to whoever is there next.
  const reading = useRef<AbortController | null>(null);
  useEffect(() => {
    const here = new AbortController();
    reading.current = here;
    return () => here.abort();
  }, []);

  const handleExport = async (format: "csv" | "excel" | "pdf") => {
    const signal = reading.current?.signal;
    try {
      // The period the figures on the page answer for, not a later "now".
      const dateRange = data?.period;
      if (!dateRange) throw new Error("No figures to export");
      const { userId, hazardType, status, timeZone, dateRange: range } = answered;

      const response = await fetch("/api/analytics/export", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        signal,
        body: JSON.stringify({
          format,
          dateRange,
          range,
          userId,
          hazardType,
          status,
          timeZone,
          version: data.version,
        }),
      });

      if (signal?.aborted) return;
      if (response.status === 409) {
        // Someone changed a report: a file made now wouldn't match the page.
        toast.error("The figures have changed. They're being refreshed, then export again.");
        reload();
        return;
      }
      if (!response.ok) throw new Error("Export failed");

      const blob = await response.blob();
      if (signal?.aborted) return;
      const url = window.URL.createObjectURL(blob);
      const a = document.createElement("a");
      a.href = url;
      a.download = `analytics-export.${format === "excel" ? "xlsx" : format}`;
      document.body.appendChild(a);
      a.click();
      window.URL.revokeObjectURL(url);
      document.body.removeChild(a);

      toast.success(`Successfully exported as ${format.toUpperCase()}`);
    } catch (err) {
      if (signal?.aborted) return;
      console.error("Export error:", err);
      toast.error(`Failed to export as ${format}`);
    }
  };

  const currentPeriod = reportPeriod(query as { dateRange: string });
  const periodName = currentPeriod ? periodLabel(filters.dateRange, currentPeriod) : "";

  // These answer for a window or for people of their own, so they stand whether
  // or not the person chosen has a report in the period.
  const forecastCard = !moneyWithheld && (
    <DashboardPanel padded={false}>
      {projectionData ? (
        <RevenueProjection
          historical={projectionData.historical}
          observedDays={projectionData.observedDays}
          projected={projectionData.projected}
          totals={projectionData.projectedTotals}
          trend={projectionData.trend}
        />
      ) : projectionUnavailable ? (
        <div className="p-10 sm:p-12 text-center space-y-2">
          <p className="font-medium text-foreground">
            Revenue forecast unavailable
          </p>
          <p className="text-sm text-muted-foreground">
            It is worked out from the last 90 days, whatever the date
            range above.
          </p>
          <Button type="button" variant="outline" size="sm" onClick={reload}>
            Retry
          </Button>
        </div>
      ) : (
        <div className="p-10 sm:p-12 text-center space-y-3">
          <Loader2 className="h-7 w-7 text-brand-harbour-500 animate-spin mx-auto" />
          <p className="text-sm text-muted-foreground">
            Calculating revenue forecast…
          </p>
        </div>
      )}
    </DashboardPanel>
  );
  const monthlyCard = (
    <DashboardPanel padded={false}>
      <MonthlyVolumeChart filters={ownWindow} months={12} onAsOf={onAsOf} />
    </DashboardPanel>
  );
  const billingCard = isPlatformOperator && (
      <DashboardPanel padded={false}>
        <BillingOverview />
      </DashboardPanel>
  );
  const activityCard = activityFeedData ? (
    <DashboardPanel padded={false}>
      <ActivityFeed
        activities={activityFeedData.activities}
        whose={activityFeedData.wholeBusiness ? "you and the team members you can see" : undefined}
      />
    </DashboardPanel>
  ) : (
    <NotLoaded what="The recent activity" onRetry={reload} />
  );

  return (
    <DashboardPageFrame className="w-full space-y-6 pb-10 pt-2">
      <DashboardListPageHeader
        eyebrow={ADVANCED_WORKSPACE_EYEBROW}
        title="Analytics"
        description="Reports, revenue, and completion trends for you or a team member."
        icon={<BarChart3 className="h-7 w-7 text-brand-harbour-700 dark:text-brand-harbour-400" aria-hidden />}
        secondaryLinks={workspaceHubLinks({ omitHref: "/dashboard/analytics" })}
      />

      <DashboardPanel className="p-3 sm:p-4">
        <AnalyticsFilters
          onFiltersChange={choose}
          isLoading={loading}
          onExport={data?.period && data.version && !moneyWithheld ? handleExport : undefined}
        />
      </DashboardPanel>

      {selectedMember?.id === filters.userId && selectedMember &&
        (session?.user?.role === "ADMIN" ||
          session?.user?.role === "MANAGER") && (
          <div className="flex items-center gap-3 rounded-lg border border-border bg-card p-4">
            <div
              className={cn(
                "rounded-lg p-2",
                selectedMember.role === "MANAGER"
                  ? "bg-info-subtle text-info-subtle-foreground"
                  : "bg-brand-harbour-500/10 text-brand-harbour-600 dark:text-brand-harbour-400",
              )}
            >
              {selectedMember.role === "MANAGER" ? (
                <UserCog className="h-5 w-5" />
              ) : (
                <Wrench className="h-5 w-5" />
              )}
            </div>
            <div className="min-w-0">
              <p className="text-sm font-medium text-foreground">
                Viewing analytics for{" "}
                <span className="font-semibold">
                  {selectedMember.name || selectedMember.email}
                </span>
              </p>
              <p className="text-xs text-muted-foreground mt-0.5">
                {selectedMember.role === "MANAGER" ? "Manager" : "Technician"} ·{" "}
                {selectedMember.email}
              </p>
            </div>
          </div>
        )}

      {error && (
        <div className="flex flex-wrap items-center justify-between gap-3 rounded-lg border border-destructive/30 bg-destructive/10 px-4 py-3">
          <p className="text-sm font-medium text-destructive">{error}</p>
          <Button
            type="button"
            variant="outline"
            size="sm"
            onClick={reload}
          >
            Retry
          </Button>
        </div>
      )}

      {unsettled && !loading && !error && (
        <div
          role="status"
          className="flex flex-wrap items-center justify-between gap-3 rounded-lg border border-border bg-muted/40 px-4 py-3"
        >
          <p className="text-sm text-foreground">
            Reports are being changed right now, so some cards may not agree with each other yet.
          </p>
          <Button type="button" variant="outline" size="sm" onClick={reload}>
            Refresh figures
          </Button>
        </div>
      )}

      {loading ? (
        <div className="space-y-6" aria-busy="true" aria-label="Loading analytics">
          <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-4">
            {Array.from({ length: 4 }).map((_, i) => (
              <DashboardPanel key={i}>
                <Skeleton className="h-3 w-24 mb-3" />
                <Skeleton className="h-8 w-20" />
              </DashboardPanel>
            ))}
          </div>
          <DashboardPanel>
            <Skeleton className="h-4 w-40 mb-4" />
            <Skeleton className="h-48 w-full" />
          </DashboardPanel>
          <div className="grid lg:grid-cols-3 gap-4">
            {Array.from({ length: 3 }).map((_, i) => (
              <DashboardPanel key={i}>
                <Skeleton className="h-4 w-32 mb-4" />
                <Skeleton className="h-32 w-full" />
              </DashboardPanel>
            ))}
          </div>
        </div>
      ) : error ? (
        // RA-8084: a failed load is unknown, not empty. The banner above carries Retry.
        <p className="py-12 text-center text-sm text-muted-foreground">
          Analytics could not be loaded for this period.
        </p>
      ) : isEmpty && !hadReportsBefore ? (
        <div className="space-y-6">
          <div className="rounded-lg border border-border bg-card p-8 sm:p-12 text-center space-y-4">
            <div className="mx-auto flex h-14 w-14 items-center justify-center rounded-full bg-muted">
              <BarChart3 className="h-7 w-7 text-muted-foreground" />
            </div>
            <div className="space-y-2">
              <h2 className="text-lg font-semibold text-foreground">
                {isFiltered ? "No reports match these filters" : "No reports in this period"}
              </h2>
              <p className="text-sm text-muted-foreground max-w-md mx-auto">
                {isFiltered
                  ? "Try another hazard, status or person, or a longer date range."
                  : "Try a longer date range, or create a report to see revenue trends and performance here."}
              </p>
            </div>
            <div className="flex flex-wrap justify-center gap-2 pt-1">
              <Button asChild>
                <Link href="/dashboard/reports/new">
                  <FileText className="h-4 w-4 mr-2" />
                  Create a report
                </Link>
              </Button>
              <Button variant="outline" asChild>
                <Link href="/dashboard/inspections">Go to inspections</Link>
              </Button>
            </div>
          </div>
          {forecastCard}
          {monthlyCard}
          {billingCard}
          {activityCard}
        </div>
      ) : (
        <div className="space-y-6">
          {insights && (
            <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-4">
              <DashboardPanel>
                <div className="flex items-center justify-between gap-3">
                  <div>
                    <p className="text-xs font-medium uppercase tracking-wide text-muted-foreground">
                      Growth rate
                    </p>
                    <p
                      className={cn(
                        "text-2xl font-semibold tabular-nums mt-1",
                        insights.growing
                          ? "text-success"
                          : insights.shrinking
                            ? "text-destructive"
                            : "text-foreground",
                      )}
                    >
                      {insights.growth}
                    </p>
                  </div>
                  {insights.growing ? (
                    <TrendingUp className="h-7 w-7 text-success shrink-0" />
                  ) : insights.shrinking ? (
                    <TrendingDown className="h-7 w-7 text-destructive shrink-0" />
                  ) : (
                    <Minus className="h-7 w-7 text-muted-foreground shrink-0" />
                  )}
                </div>
              </DashboardPanel>

              <DashboardPanel>
                <div className="flex items-center justify-between gap-3">
                  <div>
                    <p className="text-xs font-medium uppercase tracking-wide text-muted-foreground">
                      Efficiency score
                    </p>
                    <p className="text-2xl font-semibold text-foreground tabular-nums mt-1">
                      {insights.efficiencyScore === null ? "—" : `${insights.efficiencyScore}%`}
                    </p>
                  </div>
                  <Zap className="h-7 w-7 text-muted-foreground shrink-0" />
                </div>
              </DashboardPanel>

              <DashboardPanel>
                <div className="flex items-center justify-between gap-3">
                  <div className="min-w-0">
                    <p className="text-xs font-medium uppercase tracking-wide text-muted-foreground">
                      Top hazard type
                    </p>
                    <p className="text-lg font-semibold text-foreground mt-1 truncate">
                      {insights.topHazard}
                    </p>
                    <p className="text-xs text-muted-foreground">
                      {insights.topHazardCount} reports{insights.topHazardShared ? " each" : ""}
                    </p>
                  </div>
                  <Activity className="h-7 w-7 text-muted-foreground shrink-0" />
                </div>
              </DashboardPanel>

              {insights.avgValuePerReport != null && (
              <DashboardPanel>
                <div className="flex items-center justify-between gap-3">
                  <div>
                    <p className="text-xs font-medium uppercase tracking-wide text-muted-foreground">
                      Avg value / report
                    </p>
                    <p className="text-2xl font-semibold text-foreground tabular-nums mt-1">
                      {shortMoney(insights.avgValuePerReport)}
                    </p>
                  </div>
                  <DollarSign className="h-7 w-7 text-muted-foreground shrink-0" />
                </div>
              </DashboardPanel>
              )}
            </div>
          )}

          {!moneyWithheld && <AINarrativeCard filters={query} onAsOf={onAsOf} />}

          {insightsData ? (
            <ExecutiveSummary
              summary={insightsData.summary}
              periodLabel={periodName}
              loading={loading}
            />
          ) : (
            <DashboardPanel>
              <div className="flex flex-wrap items-center justify-between gap-3">
                <p className="text-sm text-muted-foreground">
                  The summary, top movers and turnaround couldn&apos;t be loaded for this period.
                </p>
                <Button type="button" variant="outline" size="sm" onClick={reload}>
                  Retry
                </Button>
              </div>
            </DashboardPanel>
          )}

          <KPICards data={data?.kpis || null} />

          <div className="grid lg:grid-cols-3 gap-4 sm:gap-6">
            <PeriodComparison
              data={data?.periodComparison ?? null}
              currentLabel="This period"
              previousLabel="Previous period"
              loading={loading}
            />
            <StatusPipeline
              data={data?.statusDistribution ?? []}
              loading={loading}
            />
            <ActivityByDay data={data?.byDayOfWeek ?? []} loading={loading} />
          </div>

          {insightsData && (
            <InsightsMovers
              topGrowingClients={insightsData.topGrowingClients ?? []}
              slowestHazards={insightsData.slowestHazards ?? []}
              fastestHazards={insightsData.fastestHazards ?? []}
              loading={loading}
            />
          )}

          <DashboardPanel>
            <RevenueChart
              data={data?.reportTrendData || []}
              dateRange={periodName}
              daily={data?.daily}
            />
          </DashboardPanel>

          <div className="grid lg:grid-cols-2 gap-4 sm:gap-6">
            <DashboardPanel padded={false}>
              <DamageTypesChart data={data?.hazardDistribution || []} />
            </DashboardPanel>

            {data?.insuranceTypeData && data.insuranceTypeData.length > 0 && (
              <DashboardPanel>
                <DashboardPanelHeader
                  title="Insurance distribution"
                  action={
                    <BarChart3 className="h-5 w-5 text-muted-foreground" />
                  }
                />
                <div className="space-y-4">
                  {data.insuranceTypeData.map((item, idx) => {
                    const maxCount = Math.max(
                      ...data.insuranceTypeData.map((i) => i.count),
                    );
                    const percentage =
                      maxCount > 0 ? (item.count / maxCount) * 100 : 0;
                    return (
                      <div key={`${item.type}-${idx}`} className="space-y-2">
                        <div className="flex items-center justify-between gap-2">
                          <span className="text-sm font-medium text-foreground truncate">
                            {item.type || "Unknown"}
                          </span>
                          <span className="text-sm font-semibold text-brand-harbour-600 dark:text-brand-harbour-400 tabular-nums">
                            {item.count}
                          </span>
                        </div>
                        <div className="h-2 rounded-full bg-muted overflow-hidden">
                          <div
                            className="h-full rounded-full bg-brand-harbour-500 transition-all duration-500"
                            style={{ width: `${percentage}%` }}
                          />
                        </div>
                      </div>
                    );
                  })}
                </div>
                <div className="mt-4 pt-4 border-t border-border flex items-center justify-between">
                  <span className="text-sm text-muted-foreground">
                    Insurance types
                  </span>
                  <span className="text-sm font-semibold text-foreground tabular-nums">
                    {data.insuranceTypeData.length}
                  </span>
                </div>
              </DashboardPanel>
            )}
          </div>

          {(data?.statePerformance?.length ||
            data?.turnaroundTime?.length) && (
            <div className="grid lg:grid-cols-3 gap-4 sm:gap-6">
              {data?.statePerformance && data.statePerformance.length > 0 && (
                <DashboardPanel className="lg:col-span-2">
                  <DashboardPanelHeader
                    title={moneyWithheld ? "Reports by state" : "Performance by state"}
                    action={
                      <Activity className="h-5 w-5 text-muted-foreground" />
                    }
                  />
                  <ResponsiveContainer width="100%" height={250}>
                    <BarChart data={data.statePerformance.slice(0, 8)}>
                      <CartesianGrid
                        strokeDasharray="3 3"
                        className="stroke-border"
                      />
                      <XAxis
                        dataKey="state"
                        tick={{ fontSize: 12 }}
                        className="text-muted-foreground"
                        angle={-45}
                        textAnchor="end"
                        height={80}
                      />
                      <YAxis
                        tick={{ fontSize: 12 }}
                        className="text-muted-foreground"
                      />
                      <TooltipAny
                        contentStyle={CHART_TOOLTIP_STYLE}
                        formatter={(value) =>
                          moneyWithheld
                            ? [value, "Reports"]
                            : [fullMoney(Number(value ?? 0)), "Revenue"]
                        }
                      />
                      {/* One series (revenue per state, or reports for a reader who
                          may not see prices): one colour. The axis names
                          each bar, so colouring bars by state would only
                          repeat the label. */}
                      <Bar
                        dataKey={moneyWithheld ? "reports" : "value"}
                        fill={CHART_ACCENT}
                        radius={[4, 4, 0, 0]}
                      />
                    </BarChart>
                  </ResponsiveContainer>
                </DashboardPanel>
              )}

              {data?.turnaroundTime && data.turnaroundTime.length > 0 && (
                <DashboardPanel>
                  <DashboardPanelHeader
                    title="Turnaround time"
                    action={<Clock className="h-5 w-5 text-muted-foreground" />}
                  />
                  <div className="space-y-4">
                    {data.turnaroundTime.slice(0, 5).map((item, idx) => {
                      const maxHours = Math.max(
                        ...data.turnaroundTime.map((t) => t.hours),
                      );
                      const percentage =
                        maxHours > 0 ? (item.hours / maxHours) * 100 : 0;
                      return (
                        <div key={`${item.hazard}-${idx}`} className="space-y-2">
                          <div className="flex items-center justify-between gap-2">
                            <span className="text-sm font-medium text-foreground truncate">
                              {item.hazard}
                              <span className="ml-1 text-xs font-normal text-muted-foreground">
                                ({item.count} job{item.count === 1 ? "" : "s"})
                              </span>
                            </span>
                            <span className="text-sm font-semibold text-amber-600 dark:text-amber-400 tabular-nums">
                              {shownHours(item.hours)}h
                            </span>
                          </div>
                          <div className="h-2 rounded-full bg-muted overflow-hidden">
                            <div
                              className="h-full rounded-full bg-amber-500 transition-all duration-500"
                              style={{ width: `${percentage}%` }}
                            />
                          </div>
                        </div>
                      );
                    })}
                  </div>
                  {data.turnaroundTime.length > 5 && (
                    <p className="mt-4 pt-4 border-t border-border text-center text-xs text-muted-foreground">
                      +{data.turnaroundTime.length - 5} more hazard types
                    </p>
                  )}
                </DashboardPanel>
              )}
            </div>
          )}

          {forecastCard}

          <DashboardPanel padded={false}>
            <TopClientsTable data={data?.topClients ?? []} />
          </DashboardPanel>

          {monthlyCard}

          {completionData ? (
            <DashboardPanel padded={false}>
              <CompletionMetrics
                overall={completionData.overall}
                byHazardType={completionData.byHazardType}
                timeSeries={completionData.timeSeries}
                trend={completionData.trend}
              />
            </DashboardPanel>
          ) : (
            <NotLoaded what="The completion times" onRetry={reload} />
          )}

          {billingCard}

          {activityCard}

          {data?.reportTrendData && data.reportTrendData.length > 0 && (
            <DashboardPanel>
              <DashboardPanelHeader
                title="Revenue vs reports trend"
                action={
                  <div className="flex gap-1 rounded-lg border border-border p-0.5 bg-muted/40">
                    {!moneyWithheld && (
                    <button
                      type="button"
                      onClick={() => setSelectedMetric("revenue")}
                      className={cn(
                        "px-3 py-1.5 rounded-md text-sm font-medium transition-colors",
                        selectedMetric === "revenue"
                          ? "bg-background text-foreground shadow-sm"
                          : "text-muted-foreground hover:text-foreground",
                      )}
                    >
                      Revenue
                    </button>
                    )}
                    <button
                      type="button"
                      onClick={() => setSelectedMetric("reports")}
                      className={cn(
                        "px-3 py-1.5 rounded-md text-sm font-medium transition-colors",
                        selectedMetric === "reports"
                          ? "bg-background text-foreground shadow-sm"
                          : "text-muted-foreground hover:text-foreground",
                      )}
                    >
                      Reports
                    </button>
                  </div>
                }
              />
              <ResponsiveContainer width="100%" height={300}>
                <AreaChart data={data.reportTrendData}>
                  <defs>
                    <linearGradient id="colorRevenue" x1="0" y1="0" x2="0" y2="1">
                      <stop offset="5%" stopColor={REVENUE_COLOUR} stopOpacity={0.35} />
                      <stop offset="95%" stopColor={REVENUE_COLOUR} stopOpacity={0} />
                    </linearGradient>
                    <linearGradient id="colorReports" x1="0" y1="0" x2="0" y2="1">
                      <stop offset="5%" stopColor={REPORTS_COLOUR} stopOpacity={0.35} />
                      <stop offset="95%" stopColor={REPORTS_COLOUR} stopOpacity={0} />
                    </linearGradient>
                  </defs>
                  <CartesianGrid strokeDasharray="3 3" className="stroke-border" />
                  <XAxis
                    dataKey="date"
                    tick={{ fontSize: 12 }}
                    className="text-muted-foreground"
                    angle={data.reportTrendData.length > 10 ? -45 : 0}
                    textAnchor={
                      data.reportTrendData.length > 10 ? "end" : "middle"
                    }
                    height={data.reportTrendData.length > 10 ? 80 : 30}
                  />
                  <YAxis
                    yAxisId="left"
                    tick={{ fontSize: 12 }}
                    className="text-muted-foreground"
                  />
                  <YAxis
                    yAxisId="right"
                    orientation="right"
                    tick={{ fontSize: 12 }}
                    className="text-muted-foreground"
                  />
                  <TooltipAny
                    contentStyle={CHART_TOOLTIP_STYLE}
                    formatter={(value, name) => {
                      if (name === "Revenue")
                        return [
                          fullMoney(Number(value)),
                          "Revenue",
                        ];
                      return [value, "Reports"];
                    }}
                  />
                  <Legend />
                  {selectedMetric === "revenue" ? (
                    <Area
                      type="monotone"
                      dataKey="revenue"
                      stroke={REVENUE_COLOUR}
                      fillOpacity={1}
                      fill="url(#colorRevenue)"
                      name="Revenue"
                      yAxisId="left"
                    />
                  ) : (
                    <Area
                      type="monotone"
                      dataKey="reports"
                      stroke={REPORTS_COLOUR}
                      fillOpacity={1}
                      fill="url(#colorReports)"
                      name="Reports"
                      yAxisId="right"
                    />
                  )}
                </AreaChart>
              </ResponsiveContainer>
            </DashboardPanel>
          )}
        </div>
      )}
    </DashboardPageFrame>
  );
}

