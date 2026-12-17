"use client";

import { useState, useEffect } from "react";
import { useSession } from "next-auth/react";
import { useRouter } from "next/navigation";
import { notifyError, notifySuccess } from "@/lib/notify";
import {
  Users,
  Building2,
  CreditCard,
  Activity,
  Shield,
  Settings,
  TrendingUp,
  AlertCircle,
  CheckCircle,
  Clock,
  RefreshCw,
  BarChart2,
  Database,
  Loader2,
  HelpCircle,
  Bot,
  Lock,
} from "lucide-react";
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { cn } from "@/lib/utils";
import { DashboardListPageHeader } from "@/app/dashboard/components/DashboardListPageHeader";
import { DashboardPageFrame } from "@/app/dashboard/components/DashboardPageFrame";
import { ADVANCED_WORKSPACE_EYEBROW } from "@/lib/dashboard/simple-dashboard-theme";

interface AdminStats {
  totalUsers: number;
  activeUsers: number;
  totalOrganizations: number;
  activeSubscriptions: number;
  totalReports: number;
  reportsThisMonth: number;
  systemHealth: {
    database: "healthy" | "degraded" | "down";
    api: "healthy" | "degraded" | "down";
    integrations: "healthy" | "degraded" | "down";
  };
}

export default function AdminDashboardPage() {
  const { data: session, status } = useSession();
  const router = useRouter();
  const [stats, setStats] = useState<AdminStats | null>(null);
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [seeding, setSeeding] = useState(false);
  const [loadError, setLoadError] = useState<string | null>(null);

  const handleSeedDemo = async () => {
    setSeeding(true);
    try {
      const res = await fetch("/api/admin/seed-demo", { method: "POST" });
      const data = await res.json();
      if (res.ok) {
        notifySuccess(data.message || "Demo data seeded");
        if (data.seeded) fetchStats();
      } else {
        notifyError(data.error || "Failed to seed demo data");
      }
    } catch {
      notifyError("Network error — seed not run");
    } finally {
      setSeeding(false);
    }
  };

  useEffect(() => {
    if (status === "loading") return;
    if (status === "unauthenticated") {
      router.push("/login");
      return;
    }
    if (session?.user?.role !== "ADMIN") {
      router.push("/dashboard");
      return;
    }
    fetchStats();
  }, [status, session, router]);

  const fetchStats = async () => {
    setLoadError(null);
    try {
      const response = await fetch("/api/admin/stats");
      if (response.ok) {
        const data = await response.json();
        setStats(data);
        setLoadError(null);
      } else if (response.status === 403) {
        // Platform totals are staff-only. Hide the numbers; do not invent
        // an access-denied banner on a page tenant ADMIN may still open.
        setStats(null);
        setLoadError(null);
      } else {
        setStats(null);
        setLoadError("Failed to load admin stats");
      }
    } catch (error) {
      console.error("Error fetching admin stats:", error);
      setStats(null);
      setLoadError("Failed to load admin stats");
    } finally {
      setLoading(false);
    }
  };

  const handleRefresh = async () => {
    setRefreshing(true);
    await fetchStats();
    setRefreshing(false);
  };

  const getHealthBadge = (
    status: "healthy" | "degraded" | "down" | "unknown",
  ) => {
    const variants = {
      healthy: "bg-green-500/10 text-green-700 dark:text-green-400",
      degraded: "bg-amber-500/10 text-amber-700 dark:text-amber-400",
      down: "bg-red-500/10 text-red-700 dark:text-red-400",
      unknown: "bg-neutral-500/10 text-neutral-700 dark:text-neutral-400",
    };
    const icons = {
      healthy: CheckCircle,
      degraded: Clock,
      down: AlertCircle,
      unknown: HelpCircle,
    };
    const Icon = icons[status];
    return (
      <Badge className={cn("gap-1", variants[status])}>
        <Icon className="h-3 w-3" />
        {status.charAt(0).toUpperCase() + status.slice(1)}
      </Badge>
    );
  };

  if (status === "loading" || loading) {
    return (
      <div className="flex items-center justify-center min-h-[400px]">
        <div className="w-8 h-8 border-2 border-brand-harbour-400/30 border-t-brand-harbour-400 rounded-full animate-spin" />
      </div>
    );
  }

  if (session?.user?.role !== "ADMIN") {
    return (
      <div className="flex flex-col items-center justify-center min-h-[400px] gap-4">
        <Shield className="h-12 w-12 text-brand-slate dark:text-neutral-400" />
        <p className="text-neutral-600 dark:text-neutral-400">
          Admin access required
        </p>
      </div>
    );
  }

  return (
    <DashboardPageFrame className="space-y-6 pb-10 pt-2">
      <DashboardListPageHeader
        eyebrow={ADVANCED_WORKSPACE_EYEBROW}
        title="Admin Dashboard"
        description="System overview, health checks, and workspace administration."
        icon={<Shield className="h-7 w-7 text-brand-harbour-700 dark:text-brand-harbour-400" aria-hidden />}
        primaryAction={
          <Button
            variant="outline"
            size="sm"
            onClick={handleRefresh}
            disabled={refreshing}
            className="gap-2 border-brand-mist dark:border-white/20 bg-brand-navy/5 dark:bg-white/5 text-brand-navy dark:text-white hover:bg-brand-cream dark:hover:bg-white/10"
          >
            <RefreshCw className={cn("h-4 w-4", refreshing && "animate-spin")} />
            Refresh
          </Button>
        }
      />

      {loadError && (
        <div className="mb-4 rounded-lg border border-red-500/30 bg-red-500/10 px-4 py-3 text-sm text-red-700 dark:text-red-300">
          {loadError}
          <button
            type="button"
            className="ml-3 underline"
            onClick={() => void handleRefresh()}
          >
            Retry
          </button>
        </div>
      )}

      <div className="flex flex-wrap gap-3 text-sm">
        <a
          href="/dashboard/admin/pilot"
          className="underline text-brand-harbour-600 dark:text-brand-harbour-400"
        >
          NIR Pilot
        </a>
        <a
          href="/dashboard/admin/content-gate"
          className="underline text-brand-harbour-600 dark:text-brand-harbour-400"
        >
          Content Gate
        </a>
        <a
          href="/dashboard/governance"
          className="underline text-brand-harbour-600 dark:text-brand-harbour-400"
        >
          Governance
        </a>
        <a
          href="/dashboard/admin/restoration-insights"
          className="underline text-brand-harbour-600 dark:text-brand-harbour-400"
        >
          Restoration Insights
        </a>
        <a
          href="/dashboard/margot/home"
          className="underline text-brand-harbour-600 dark:text-brand-harbour-400"
        >
          Margot
        </a>
        <a
          href="/dashboard/admin/rag"
          className="underline text-brand-harbour-600 dark:text-brand-harbour-400"
        >
          RAG corpus
        </a>
        <a
          href="/dashboard/admin/portal-content"
          className="underline text-brand-harbour-600 dark:text-brand-harbour-400"
        >
          Portal content
        </a>
        <a
          href="/dashboard/settings/email"
          className="underline text-brand-harbour-600 dark:text-brand-harbour-400"
        >
          Email BYOK
        </a>
      </div>

      {stats && (
        <>
          {/* System Health */}
          <Card className="bg-white dark:bg-neutral-900 border-neutral-200 dark:border-neutral-800">
        <CardHeader>
          <CardTitle className="flex items-center gap-2 text-neutral-900 dark:text-white">
            <Activity className="h-5 w-5 text-brand-harbour-500" />
            System Health
          </CardTitle>
          <CardDescription>
            Real-time status of system components
          </CardDescription>
        </CardHeader>
        <CardContent>
          <div className="grid grid-cols-1 md:grid-cols-3 gap-4">
            <div className="flex items-center justify-between p-4 rounded-lg bg-neutral-50 dark:bg-neutral-800">
              <span className="text-neutral-600 dark:text-neutral-400">
                Database
              </span>
              {stats
                ? getHealthBadge(stats.systemHealth.database)
                : getHealthBadge("unknown")}
            </div>
            <div className="flex items-center justify-between p-4 rounded-lg bg-neutral-50 dark:bg-neutral-800">
              <span className="text-neutral-600 dark:text-neutral-400">
                API Services
              </span>
              {stats
                ? getHealthBadge(stats.systemHealth.api)
                : getHealthBadge("unknown")}
            </div>
            <div className="flex items-center justify-between p-4 rounded-lg bg-neutral-50 dark:bg-neutral-800">
              <span className="text-neutral-600 dark:text-neutral-400">
                Integrations
              </span>
              {stats
                ? getHealthBadge(stats.systemHealth.integrations)
                : getHealthBadge("unknown")}
            </div>
          </div>
        </CardContent>
      </Card>

      {/* Stats Grid */}
      <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-4 gap-4">
        <Card className="bg-white dark:bg-neutral-900 border-neutral-200 dark:border-neutral-800">
          <CardContent className="pt-6">
            <div className="flex items-center gap-4">
              <div className="p-3 rounded-lg bg-brand-harbour-500/10">
                <Users className="h-6 w-6 text-brand-harbour-500" />
              </div>
              <div>
                <p className="text-2xl font-semibold text-neutral-900 dark:text-white">
                  {stats?.totalUsers ?? "-"}
                </p>
                <p className="text-sm text-neutral-500">Total Users</p>
                <p className="text-xs text-success">
                  {stats?.activeUsers ?? 0} active
                </p>
              </div>
            </div>
          </CardContent>
        </Card>

        <Card className="bg-white dark:bg-neutral-900 border-neutral-200 dark:border-neutral-800">
          <CardContent className="pt-6">
            <div className="flex items-center gap-4">
              <div className="p-3 rounded-lg bg-violet-500/10">
                <Building2 className="h-6 w-6 text-violet-500" />
              </div>
              <div>
                <p className="text-2xl font-semibold text-neutral-900 dark:text-white">
                  {stats?.totalOrganizations ?? "-"}
                </p>
                <p className="text-sm text-neutral-500">Organizations</p>
              </div>
            </div>
          </CardContent>
        </Card>

        <Card className="bg-white dark:bg-neutral-900 border-neutral-200 dark:border-neutral-800">
          <CardContent className="pt-6">
            <div className="flex items-center gap-4">
              <div className="p-3 rounded-lg bg-green-500/10">
                <CreditCard className="h-6 w-6 text-success" />
              </div>
              <div>
                <p className="text-2xl font-semibold text-neutral-900 dark:text-white">
                  {stats?.activeSubscriptions ?? "-"}
                </p>
                <p className="text-sm text-neutral-500">Active Subscriptions</p>
              </div>
            </div>
          </CardContent>
        </Card>

        <Card className="bg-white dark:bg-neutral-900 border-neutral-200 dark:border-neutral-800">
          <CardContent className="pt-6">
            <div className="flex items-center gap-4">
              <div className="p-3 rounded-lg bg-amber-500/10">
                <TrendingUp className="h-6 w-6 text-amber-500" />
              </div>
              <div>
                <p className="text-2xl font-semibold text-neutral-900 dark:text-white">
                  {stats?.totalReports ?? "-"}
                </p>
                <p className="text-sm text-neutral-500">Total Reports</p>
                <p className="text-xs text-brand-harbour-600 dark:text-brand-harbour-400">
                  {stats?.reportsThisMonth ?? 0} this month
                </p>
              </div>
            </div>
          </CardContent>
        </Card>
      </div>
        </>
      )}

      {/* Quick Actions */}
      <Card className="bg-white dark:bg-neutral-900 border-neutral-200 dark:border-neutral-800">
        <CardHeader>
          <CardTitle className="flex items-center gap-2 text-neutral-900 dark:text-white">
            <Settings className="h-5 w-5 text-brand-harbour-500" />
            Quick Actions
          </CardTitle>
          <CardDescription>Common administrative tasks</CardDescription>
        </CardHeader>
        <CardContent>
          <div className="grid grid-cols-2 md:grid-cols-4 lg:grid-cols-5 gap-4">
            <Button
              variant="outline"
              className="flex-col h-auto py-4 gap-2"
              onClick={() => router.push("/dashboard/admin/users")}
            >
              <Users className="h-5 w-5" />
              <span className="text-sm">Users</span>
            </Button>
            <Button
              variant="outline"
              className="flex-col h-auto py-4 gap-2"
              onClick={() => router.push("/dashboard/team")}
            >
              <Users className="h-5 w-5" />
              <span className="text-sm">Manage Team</span>
            </Button>
            <Button
              variant="outline"
              className="flex-col h-auto py-4 gap-2"
              onClick={() => router.push("/dashboard/admin/usage")}
            >
              <Activity className="h-5 w-5" />
              <span className="text-sm">Usage</span>
            </Button>
            <Button
              variant="outline"
              className="flex-col h-auto py-4 gap-2"
              onClick={() => router.push("/dashboard/admin/cron-jobs")}
            >
              <Clock className="h-5 w-5" />
              <span className="text-sm">Cron Jobs</span>
            </Button>
            <Button
              variant="outline"
              className="flex-col h-auto py-4 gap-2"
              onClick={() => router.push("/dashboard/admin/client-copies")}
            >
              <Building2 className="h-5 w-5" />
              <span className="text-sm">Client Copies</span>
            </Button>
            <Button
              variant="outline"
              className="flex-col h-auto py-4 gap-2"
              onClick={() => router.push("/dashboard/admin/founding-trial")}
            >
              <CreditCard className="h-5 w-5" />
              <span className="text-sm">Founding Trial</span>
            </Button>
            <Button
              variant="outline"
              className="flex-col h-auto py-4 gap-2"
              onClick={() => router.push("/dashboard/governance")}
            >
              <Shield className="h-5 w-5" />
              <span className="text-sm">Governance</span>
            </Button>
            <Button
              variant="outline"
              className="flex-col h-auto py-4 gap-2"
              onClick={() => router.push("/dashboard/admin/content-gate")}
            >
              <Lock className="h-5 w-5" />
              <span className="text-sm">Content Gate</span>
            </Button>
            <Button
              variant="outline"
              className="flex-col h-auto py-4 gap-2"
              onClick={() =>
                router.push("/dashboard/admin/restoration-insights")
              }
            >
              <BarChart2 className="h-5 w-5" />
              <span className="text-sm">Insights</span>
            </Button>
            <Button
              variant="outline"
              className="flex-col h-auto py-4 gap-2"
              onClick={() => router.push("/dashboard/admin/evidence-review")}
            >
              <CheckCircle className="h-5 w-5" />
              <span className="text-sm">Evidence Review</span>
            </Button>
            <Button
              variant="outline"
              className="flex-col h-auto py-4 gap-2"
              onClick={() => router.push("/dashboard/admin/business")}
            >
              <Building2 className="h-5 w-5" />
              <span className="text-sm">Business Metrics</span>
            </Button>
            <Button
              variant="outline"
              className="flex-col h-auto py-4 gap-2"
              onClick={() => router.push("/dashboard/admin/rag")}
            >
              <Database className="h-5 w-5" />
              <span className="text-sm">RAG</span>
            </Button>
            <Button
              variant="outline"
              className="flex-col h-auto py-4 gap-2"
              onClick={() => router.push("/dashboard/margot/home")}
            >
              <Bot className="h-5 w-5" />
              <span className="text-sm">Margot</span>
            </Button>
            <Button
              variant="outline"
              className="flex-col h-auto py-4 gap-2"
              onClick={() => router.push("/dashboard/subscription")}
            >
              <CreditCard className="h-5 w-5" />
              <span className="text-sm">Subscription</span>
            </Button>
            <Button
              variant="outline"
              className="flex-col h-auto py-4 gap-2"
              onClick={() => router.push("/dashboard/analytics")}
            >
              <TrendingUp className="h-5 w-5" />
              <span className="text-sm">Analytics</span>
            </Button>
            <Button
              variant="outline"
              className="flex-col h-auto py-4 gap-2"
              onClick={() => router.push("/dashboard/settings")}
            >
              <Settings className="h-5 w-5" />
              <span className="text-sm">Settings</span>
            </Button>
            <Button
              variant="outline"
              className="flex-col h-auto py-4 gap-2 border-brand-harbour-200 dark:border-brand-harbour-800/60 text-brand-harbour-600 dark:text-brand-harbour-400 hover:bg-brand-harbour-50 dark:hover:bg-brand-harbour-950/30"
              onClick={() => router.push("/dashboard/admin/pilot")}
            >
              <BarChart2 className="h-5 w-5" />
              <span className="text-sm">NIR Pilot</span>
            </Button>
            <Button
              variant="outline"
              className="flex-col h-auto py-4 gap-2 border-purple-200 dark:border-purple-800/60 text-purple-600 dark:text-purple-400 hover:bg-purple-50 dark:hover:bg-purple-950/30"
              onClick={() => router.push("/dashboard/admin/ai-lab")}
            >
              <Activity className="h-5 w-5" />
              <span className="text-sm">AI Lab</span>
            </Button>
            <Button
              variant="outline"
              className="flex-col h-auto py-4 gap-2 border-warning-subtle-foreground/30 text-warning-subtle-foreground hover:bg-warning-subtle dark:hover:bg-amber-950/30"
              onClick={handleSeedDemo}
              disabled={seeding}
            >
              {seeding ? (
                <Loader2 className="h-5 w-5 animate-spin" />
              ) : (
                <Database className="h-5 w-5" />
              )}
              <span className="text-sm">
                {seeding ? "Seeding…" : "Load Demo"}
              </span>
            </Button>
          </div>
        </CardContent>
      </Card>
    </DashboardPageFrame>
  );
}
