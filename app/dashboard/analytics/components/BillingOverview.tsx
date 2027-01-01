"use client";

import { useState, useEffect } from "react";
import {
  DollarSign,
  TrendingUp,
  TrendingDown,
  AlertTriangle,
  RefreshCw,
  ShieldCheck,
  UserMinus,
  Clock,
  Package,
} from "lucide-react";
import {
  Tooltip,
  ResponsiveContainer,
  PieChart,
  Pie,
  Cell,
  Legend,
} from "recharts";
import { cn } from "@/lib/utils";
import {
  CHART_NEUTRAL,
  CHART_STATUS,
  CHART_TOOLTIP_STYLE,
} from "@/lib/charts/palette";
import toast from "react-hot-toast";

interface BillingData {
  mrr: {
    total: number;
    monthly: number;
    yearly: number;
    formatted: string;
  };
  /** Subscribed, with the first charge still to come. */
  committed?: { count: number; monthly: number };
  arr: {
    total: number;
    formatted: string;
  };
  subscriptions: {
    active: number;
    trial: number;
    canceled: number;
    expired: number;
    pastDue: number;
    total: number;
    byPlan: {
      monthly: number;
      yearly: number;
      other: number;
    };
  };
  metrics: {
    conversionRate: number;
    churnRate: number;
    trialsExpiringSoon: number;
    canceledLast30Days: number;
    /** Subscribers with no start date on record. */
    undatedSubscribers?: number;
  };
  addonRevenue: {
    thisMonth: number;
    previousMonth: number;
    change: number | string;
    /** In words, such as "+12.5%", or "New" when there was none before. */
    changeText?: string;
    purchaseCount: number;
    formatted: string;
  };
  creditUsage: {
    totalUsed: number;
    totalRemaining: number;
  };
  recentAddons: Array<{
    addonName: string;
    amount: number;
    currency: string;
    purchasedAt: string;
    userName: string;
  }>;
  /** Null when it could not be read. */
  revenueTrend: Array<{
    month: string;
    addonRevenue: number;
    purchaseCount: number;
    estimatedMRR: number;
  }> | null;
  totalUsers: number;
}

// Subscription states carry meaning, so they wear the status colours; the
// legend beside the pie names each one, so colour never stands alone.
const STATUS_COLORS = [
  CHART_STATUS.good, // active
  CHART_STATUS.info, // trial
  CHART_STATUS.critical, // canceled
  CHART_NEUTRAL, // expired
  CHART_STATUS.warning, // past due
];

export default function BillingOverview() {
  const [data, setData] = useState<BillingData | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    fetchBillingData();
  }, []);

  const fetchBillingData = async () => {
    try {
      setLoading(true);
      setError(null);
      const res = await fetch("/api/analytics/billing-overview");
      if (!res.ok) {
        if (res.status === 403) {
          setError("Admin access required");
          return;
        }
        throw new Error("Failed to load billing data");
      }
      const json = await res.json();
      setData(json);
    } catch (err) {
      console.error("Error fetching billing overview:", err);
      setError(
        err instanceof Error ? err.message : "Failed to load billing data",
      );
      toast.error("Failed to load billing overview");
    } finally {
      setLoading(false);
    }
  };

  if (loading) {
    return (
      <div className="p-6">
        <div className="flex items-center gap-3 mb-6">
          <div
            className={cn(
              "w-8 h-8 rounded-lg animate-pulse",
              "bg-muted",
            )}
          />
          <div
            className={cn(
              "w-48 h-6 rounded animate-pulse",
              "bg-muted",
            )}
          />
        </div>
        <div className="grid grid-cols-2 md:grid-cols-4 gap-4">
          {[...Array(4)].map((_, i) => (
            <div
              key={i}
              className={cn(
                "h-28 rounded-xl animate-pulse",
                "bg-muted/50",
              )}
            />
          ))}
        </div>
      </div>
    );
  }

  if (error) {
    return (
      <div className="p-6">
        <div
          className={cn(
            "p-4 rounded-xl",
            "bg-red-50 dark:bg-red-500/10",
            "border border-red-200 dark:border-red-500/30",
          )}
        >
          <p
            className={cn(
              "text-sm font-medium",
              "text-destructive dark:text-destructive",
            )}
          >
            {error}
          </p>
        </div>
      </div>
    );
  }

  if (!data) return null;
  const change = Number.parseFloat(String(data.addonRevenue.change)) || 0;
  const changeText = data.addonRevenue.changeText ?? `${change > 0 ? "+" : ""}${change}%`;
  const addonsGrew = change >= 0;

  const subscriptionPieData = [
    {
      name: "Active",
      value: data.subscriptions.active,
      color: STATUS_COLORS[0],
    },
    { name: "Trial", value: data.subscriptions.trial, color: STATUS_COLORS[1] },
    {
      name: "Canceled",
      value: data.subscriptions.canceled,
      color: STATUS_COLORS[2],
    },
    {
      name: "Expired",
      value: data.subscriptions.expired,
      color: STATUS_COLORS[3],
    },
    {
      name: "Past Due",
      value: data.subscriptions.pastDue,
      color: STATUS_COLORS[4],
    },
  ].filter((d) => d.value > 0);

  return (
    <div className="p-6 space-y-6">
      {/* Header */}
      <div className="flex items-center justify-between">
        <div className="flex items-center gap-3">
          <div className="p-2 rounded-lg bg-emerald-500/10">
            <DollarSign className="w-5 h-5 text-success" />
          </div>
          <div>
            <h3
              className={cn(
                "text-lg font-semibold",
                "text-foreground",
              )}
            >
              All businesses: revenue and billing
            </h3>
            <p
              className={cn("text-xs", "text-muted-foreground")}
            >
              Every RestoreAssist customer, whatever the filters above
            </p>
          </div>
        </div>
        <button
          onClick={fetchBillingData}
          className={cn(
            "p-2 rounded-lg transition-colors",
            "text-muted-foreground",
            "hover:bg-muted/60",
          )}
          title="Refresh billing data"
        >
          <RefreshCw className="w-4 h-4" />
        </button>
      </div>

      {/* MRR & ARR Cards */}
      <div className="grid grid-cols-2 md:grid-cols-4 gap-4">
        {/* MRR */}
        <div className="bg-white dark:bg-slate-900/50 border border-neutral-200 dark:border-slate-700/60 rounded-xl p-4">
          <p
            className={cn(
              "text-xs mb-1",
              "text-muted-foreground",
            )}
          >
            Monthly Recurring Revenue
          </p>
          <p className="text-2xl font-bold text-foreground tabular-nums">
            {data.mrr.formatted}
          </p>
          <div className="flex items-center gap-1 mt-1">
            <span
              className={cn("text-xs", "text-muted-foreground")}
            >
              {data.subscriptions.byPlan.monthly} monthly,{" "}
              {data.subscriptions.byPlan.yearly} yearly
              {data.subscriptions.byPlan.other > 0 &&
                `, ${data.subscriptions.byPlan.other} on other plans not counted here`}
            </span>
          </div>
          {!!data.committed?.count && (
            <p className="text-xs mt-1 text-muted-foreground">
              Not counted: {data.committed.count} still in free days, ${data.committed.monthly.toLocaleString("en-AU")} a month from when they end
            </p>
          )}
        </div>

        {/* ARR */}
        <div className="bg-white dark:bg-slate-900/50 border border-neutral-200 dark:border-slate-700/60 rounded-xl p-4">
          <p
            className={cn(
              "text-xs mb-1",
              "text-muted-foreground",
            )}
          >
            Annual Recurring Revenue
          </p>
          <p className="text-2xl font-bold text-foreground tabular-nums">
            {data.arr.formatted}
          </p>
          <div className="flex items-center gap-1 mt-1">
            <span
              className={cn("text-xs", "text-muted-foreground")}
            >
              {data.subscriptions.active} active subscribers
            </span>
          </div>
        </div>

        {/* Add-on Revenue */}
        <div className="bg-white dark:bg-slate-900/50 border border-neutral-200 dark:border-slate-700/60 rounded-xl p-4">
          <p
            className={cn(
              "text-xs mb-1",
              "text-muted-foreground",
            )}
          >
            Add-on Revenue (30d)
          </p>
          <p className="text-2xl font-bold text-foreground tabular-nums">
            {data.addonRevenue.formatted}
          </p>
          <div className="flex items-center gap-1 mt-1">
            {changeText !== "0%" ? (
              <>
                {addonsGrew ? (
                  <TrendingUp className="w-3 h-3 text-success" />
                ) : (
                  <TrendingDown className="w-3 h-3 text-destructive" />
                )}
                <span
                  className={cn(
                    "text-xs",
                    addonsGrew
                      ? "text-success"
                      : "text-destructive",
                  )}
                >
                  {changeText} vs prev
                </span>
              </>
            ) : (
              <span
                className={cn(
                  "text-xs",
                  "text-muted-foreground",
                )}
              >
                {data.addonRevenue.purchaseCount} purchases
              </span>
            )}
          </div>
        </div>

        {/* Total Users */}
        <div className="bg-white dark:bg-slate-900/50 border border-neutral-200 dark:border-slate-700/60 rounded-xl p-4">
          <p
            className={cn(
              "text-xs mb-1",
              "text-muted-foreground",
            )}
          >
            Total Users
          </p>
          <p className="text-2xl font-bold text-foreground tabular-nums">
            {data.totalUsers}
          </p>
          <div className="flex items-center gap-1 mt-1">
            <span
              className={cn("text-xs", "text-muted-foreground")}
            >
              {data.subscriptions.active + data.subscriptions.trial}{" "}
              paying/trial
            </span>
          </div>
        </div>
      </div>

      {/* Health Metrics Row */}
      <div className="grid grid-cols-2 md:grid-cols-4 gap-4">
        {/* Conversion Rate */}
        <div
          className={cn(
            "flex items-center gap-3 p-3 rounded-xl",
            "bg-muted/40",
            "border border-neutral-200 dark:border-slate-700/60/30",
          )}
        >
          <div className="p-2 rounded-lg bg-emerald-500/10">
            <ShieldCheck className="w-4 h-4 text-success" />
          </div>
          <div>
            <p
              className={cn("text-xs", "text-muted-foreground")}
            >
              Trials That Subscribed
            </p>
            <p
              className={cn(
                "text-lg font-bold",
                "text-foreground",
              )}
            >
              {data.metrics.conversionRate}%
            </p>
          </div>
        </div>

        {/* Churn Rate */}
        <div
          className={cn(
            "flex items-center gap-3 p-3 rounded-xl",
            "bg-muted/40",
            "border border-neutral-200 dark:border-slate-700/60/30",
          )}
        >
          <div className="p-2 rounded-lg bg-red-500/10">
            <UserMinus className="w-4 h-4 text-destructive" />
          </div>
          <div>
            <p
              className={cn("text-xs", "text-muted-foreground")}
            >
              Churn Rate (30d)
            </p>
            <p
              className={cn(
                "text-lg font-bold",
                data.metrics.churnRate > 5
                  ? "text-destructive"
                  : "text-foreground",
              )}
            >
              {data.metrics.churnRate}%
            </p>
            {!!data.metrics.undatedSubscribers && (
              <p className="text-xs text-muted-foreground">
                Counts {data.metrics.undatedSubscribers} with no start date on record as already subscribed
              </p>
            )}
          </div>
        </div>

        {/* Trials Expiring Soon */}
        <div
          className={cn(
            "flex items-center gap-3 p-3 rounded-xl",
            "bg-muted/40",
            "border border-neutral-200 dark:border-slate-700/60/30",
          )}
        >
          <div className="p-2 rounded-lg bg-amber-500/10">
            <Clock className="w-4 h-4 text-warning" />
          </div>
          <div>
            <p
              className={cn("text-xs", "text-muted-foreground")}
            >
              Trials Expiring (7d)
            </p>
            <p
              className={cn(
                "text-lg font-bold",
                data.metrics.trialsExpiringSoon > 0
                  ? "text-warning"
                  : "text-foreground",
              )}
            >
              {data.metrics.trialsExpiringSoon}
            </p>
          </div>
        </div>

        {/* Ended in the last 30 days: cancelled, unpaid or paused */}
        <div
          className={cn(
            "flex items-center gap-3 p-3 rounded-xl",
            "bg-muted/40",
            "border border-neutral-200 dark:border-slate-700/60/30",
          )}
        >
          <div className="p-2 rounded-lg bg-slate-500/10">
            <AlertTriangle className="w-4 h-4 text-slate-500" />
          </div>
          <div>
            <p
              className={cn("text-xs", "text-muted-foreground")}
            >
              Subscriptions Ended (30d)
            </p>
            <p
              className={cn(
                "text-lg font-bold",
                "text-foreground",
              )}
            >
              {data.metrics.canceledLast30Days}
            </p>
          </div>
        </div>
      </div>

      {/* Charts Row */}
      <div className="grid lg:grid-cols-2 gap-6">
        {/* Subscription Distribution Pie */}
        <div>
          <h4
            className={cn(
              "text-sm font-semibold mb-4",
              "text-foreground",
            )}
          >
            Subscription Distribution
          </h4>
          {subscriptionPieData.length > 0 ? (
            <ResponsiveContainer width="100%" height={220}>
              <PieChart>
                <Pie
                  data={subscriptionPieData}
                  cx="50%"
                  cy="50%"
                  innerRadius={55}
                  outerRadius={85}
                  paddingAngle={3}
                  dataKey="value"
                  nameKey="name"
                >
                  {subscriptionPieData.map((entry, index) => (
                    <Cell key={`cell-${index}`} fill={entry.color} />
                  ))}
                </Pie>
                <Tooltip
                  contentStyle={{ ...CHART_TOOLTIP_STYLE, fontSize: "12px" }}
                  formatter={
                    ((value: any, name: string) => [
                      `${value} users`,
                      name,
                    ]) as any
                  }
                />
                <Legend
                  formatter={(value: string) => (
                    <span
                      className={cn(
                        "text-xs",
                        "text-foreground/90",
                      )}
                    >
                      {value}
                    </span>
                  )}
                />
              </PieChart>
            </ResponsiveContainer>
          ) : (
            <div className="h-[220px] flex items-center justify-center">
              <p
                className={cn(
                  "text-sm",
                  "text-muted-foreground",
                )}
              >
                No subscription data
              </p>
            </div>
          )}
        </div>

        {/* Plan Split + Credit Usage */}
        <div className="space-y-6">
          {/* Plan Split */}
          <div>
            <h4
              className={cn(
                "text-sm font-semibold mb-3",
                "text-foreground",
              )}
            >
              Active Plan Breakdown
            </h4>
            <div className="space-y-3">
              {[
                {
                  label: "Monthly Plan",
                  count: data.subscriptions.byPlan.monthly,
                  color: "bg-blue-500",
                  revenue: `$${data.mrr.monthly.toLocaleString()}/mo`,
                },
                {
                  label: "Yearly Plan",
                  count: data.subscriptions.byPlan.yearly,
                  color: "bg-purple-500",
                  revenue: `$${data.mrr.yearly.toLocaleString()}/mo equiv`,
                },
                // Active too, so the lines add up to everyone who is.
                {
                  label: "Still In Free Days",
                  count: data.committed?.count ?? 0,
                  color: "bg-teal-500",
                  revenue: "Nothing charged yet",
                },
                {
                  label: "Lifetime And Other Plans",
                  count: data.subscriptions.byPlan.other,
                  color: "bg-slate-500",
                  revenue: "No monthly charge counted",
                },
              ].filter((plan, i) => i < 2 || plan.count > 0).map((plan) => (
                <div
                  key={plan.label}
                  className={cn(
                    "flex items-center justify-between p-3 rounded-lg",
                    "bg-muted/40",
                  )}
                >
                  <div className="flex items-center gap-3">
                    <div className={cn("w-3 h-3 rounded-full", plan.color)} />
                    <span
                      className={cn(
                        "text-sm font-medium",
                        "text-foreground/90",
                      )}
                    >
                      {plan.label}
                    </span>
                  </div>
                  <div className="text-right">
                    <span
                      className={cn(
                        "text-sm font-bold",
                        "text-foreground",
                      )}
                    >
                      {plan.count}
                    </span>
                    <p
                      className={cn(
                        "text-xs",
                        "text-muted-foreground",
                      )}
                    >
                      {plan.revenue}
                    </p>
                  </div>
                </div>
              ))}
            </div>
          </div>

          {/* Credit Usage */}
          <div>
            <h4
              className={cn(
                "text-sm font-semibold mb-3",
                "text-foreground",
              )}
            >
              Credit Usage (Active and Trial Users)
            </h4>
            <div className="grid grid-cols-2 gap-3">
              <div
                className={cn(
                  "p-3 rounded-lg",
                  "bg-muted/40",
                )}
              >
                <p
                  className={cn(
                    "text-xs mb-1",
                    "text-muted-foreground",
                  )}
                >
                  Total Used
                </p>
                <p
                  className={cn(
                    "text-lg font-bold",
                    "text-foreground",
                  )}
                >
                  {data.creditUsage.totalUsed.toLocaleString()}
                </p>
              </div>
              <div
                className={cn(
                  "p-3 rounded-lg",
                  "bg-muted/40",
                )}
              >
                <p
                  className={cn(
                    "text-xs mb-1",
                    "text-muted-foreground",
                  )}
                >
                  Remaining
                </p>
                <p
                  className={cn(
                    "text-lg font-bold",
                    "text-foreground",
                  )}
                >
                  {data.creditUsage.totalRemaining.toLocaleString()}
                </p>
              </div>
            </div>
          </div>
        </div>
      </div>

      {/* Recent Add-on Purchases */}
      {data.recentAddons.length > 0 && (
        <div>
          <h4
            className={cn(
              "text-sm font-semibold mb-3",
              "text-foreground",
            )}
          >
            Recent Add-on Purchases
          </h4>
          <div className="space-y-2">
            {data.recentAddons.slice(0, 5).map((addon, idx) => (
              <div
                key={idx}
                className={cn(
                  "flex items-center justify-between p-3 rounded-lg",
                  "bg-muted/40",
                  "border border-neutral-100 dark:border-slate-700/30",
                )}
              >
                <div className="flex items-center gap-3">
                  <div className="p-1.5 rounded-md bg-purple-500/10">
                    <Package className="w-3.5 h-3.5 text-muted-foreground" />
                  </div>
                  <div>
                    <p
                      className={cn(
                        "text-sm font-medium",
                        "text-foreground/90",
                      )}
                    >
                      {addon.addonName}
                    </p>
                    <p
                      className={cn(
                        "text-xs",
                        "text-muted-foreground",
                      )}
                    >
                      {addon.userName}
                    </p>
                  </div>
                </div>
                <div className="text-right">
                  <p className="text-sm font-bold text-success">
                    ${addon.amount.toFixed(2)} {addon.currency}
                  </p>
                  <p
                    className={cn(
                      "text-xs",
                      "text-muted-foreground",
                    )}
                  >
                    {new Date(addon.purchasedAt).toLocaleDateString()}
                  </p>
                </div>
              </div>
            ))}
          </div>
        </div>
      )}
    </div>
  );
}
