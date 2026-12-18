"use client";

import { useSession } from "next-auth/react";
import type { Session } from "next-auth";
import { useEffect, useMemo, type ReactNode } from "react";
import { useRouter, useSearchParams } from "next/navigation";
import Link from "next/link";
import { useFetchWithError } from "@/lib/client/useFetchWithError";
import toast from "react-hot-toast";
import { TechLicenceBanner } from "@/components/dashboard/TechLicenceBanner";
import { HomeAddons } from "@/components/addons/HomeAddons";
import { BasicReportWithoutKeyCta } from "@/components/onboarding/BasicReportWithoutKeyCta";
import { InboundJobAlert } from "@/components/dashboard/InboundJobAlert";
import { SimpleModeExploreBanner } from "@/components/dashboard/SimpleModeExploreBanner";
import { TODAY_TIMEOUT_MS, Today } from "@/components/dashboard/Today";
import { EvaluatorScoreBadge } from "@/components/SessionMetadataCard";
import { DashboardPanel } from "@/app/dashboard/components/DashboardPanel";
import { SimpleDashboardPageFrame } from "@/app/dashboard/components/SimpleDashboardPageFrame";
import {
  CalendarDays,
  ClipboardCheck,
  FileText,
  MapPin,
  Receipt,
} from "lucide-react";
import type { ReportWithSessionData } from "@/lib/session-types";
import {
  isActiveInspectionStatus,
  isOutstandingInvoiceStatus,
} from "@/lib/dashboard/home-focus";
import { statusWords } from "@/lib/dashboard/status-words";
import { isHomeCounts, type HomeCounts } from "@/lib/dashboard/today";
import { getStatusConfig } from "@/lib/invoice-status";
import { cn } from "@/lib/utils";
import { Button } from "@/components/ui/button";
import { DashboardInlineNotice } from "@/components/dashboard/DashboardInlineNotice";
import { WorkspaceAccessNotice } from "@/components/dashboard/WorkspaceAccessNotice";
import { DashboardLoadFailureList } from "@/components/dashboard/DashboardLoadFailureList";
import { SignInAgainButton } from "@/components/dashboard/SignInAgainButton";
import { customerErrorMessage } from "@/lib/client/customer-error-copy";

type InspectionRow = {
  id: string;
  inspectionNumber?: string | null;
  propertyAddress?: string | null;
  status: string;
  createdAt: string;
};

type InvoiceRow = {
  id: string;
  invoiceNumber?: string | null;
  status: string;
  customerName?: string | null;
  amountDue?: number | null;
  total?: number | null;
};

function timeAgo(date: Date) {
  const diffInMinutes = Math.floor((Date.now() - date.getTime()) / (1000 * 60));
  if (diffInMinutes < 1) return "Just now";
  if (diffInMinutes < 60) return `${diffInMinutes} min ago`;
  if (diffInMinutes < 1440) return `${Math.floor(diffInMinutes / 60)}h ago`;
  return `${Math.floor(diffInMinutes / 1440)}d ago`;
}

function statusTone(status: string) {
  const s = status.toUpperCase();
  if (s === "COMPLETED" || s === "APPROVED" || s === "PAID") {
    return "bg-emerald-500/15 text-emerald-800 dark:text-emerald-300";
  }
  if (s === "OVERDUE" || s === "REJECTED") {
    return "bg-red-500/15 text-red-800 dark:text-red-300";
  }
  if (s === "PENDING" || s === "SENT" || s === "SUBMITTED" || s === "SCOPED") {
    return "bg-amber-500/15 text-amber-900 dark:text-amber-300";
  }
  return "bg-muted text-muted-foreground";
}

const PRIMARY_ACTIONS = [
  {
    href: "/dashboard/inspections/new",
    title: "New inspection",
    icon: ClipboardCheck,
    money: false,
  },
  {
    href: "/dashboard/field",
    title: "Field capture",
    icon: MapPin,
    money: false,
  },
  {
    href: "/dashboard/reports/new",
    title: "New report",
    icon: FileText,
    money: false,
  },
  {
    href: "/dashboard/invoices/new",
    title: "Get a bill out",
    icon: Receipt,
    money: true,
  },
] as const;

function LineSkeleton({ className }: { className?: string }) {
  return (
    <div
      className={cn("animate-pulse rounded-md bg-muted", className)}
      aria-hidden
    />
  );
}

function DashboardOverviewSkeleton() {
  return (
    <SimpleDashboardPageFrame>
      <div
        className="space-y-6 pt-2 sm:pt-4"
        role="status"
        aria-label="Loading dashboard"
      >
        <LineSkeleton className="h-[44rem] w-full rounded-2xl lg:h-[30rem]" />
        <LineSkeleton className="h-72 w-full rounded-xl" />
      </div>
    </SimpleDashboardPageFrame>
  );
}

export function DashboardHome() {
  const { data: session, status, update } = useSession();
  if (status === "loading") {
    return <DashboardOverviewSkeleton />;
  }
  if (status !== "authenticated" || !session?.user?.id) {
    return (
      <SimpleDashboardPageFrame>
        <div className="flex min-h-[40vh] flex-col items-center justify-center gap-4 py-12 text-center">
          <p className="text-sm text-muted-foreground">
            Sign in to open your workspace overview.
          </p>
          <SignInAgainButton label="Sign in" />
        </div>
      </SimpleDashboardPageFrame>
    );
  }
  if (session.user.organizationScopeVerified === false) {
    return (
      <SimpleDashboardPageFrame>
        <div className="py-8">
          <DashboardInlineNotice
            tone="warning"
            title="Workspace verification paused"
            body="Your saved work is preserved. Retry to refresh your organisation scope."
            action={
              <button
                type="button"
                onClick={() => {
                  void update();
                }}
                className="inline-flex min-h-11 items-center rounded-lg border border-border bg-background px-4 text-sm font-medium"
              >
                Retry workspace
              </button>
            }
          />
        </div>
      </SimpleDashboardPageFrame>
    );
  }

  // Unmount every resource reader when account or workspace changes. Cached
  // rows and delayed responses from the previous identity must never be shown.
  return (
    <DashboardWorkspace
      key={JSON.stringify([
        session.user.id,
        session.user.organizationId ?? null,
      ])}
      session={session}
    />
  );
}

type WorkspaceStatusResult = {
  hasWorkspace: boolean;
  status: "PROVISIONING" | "READY" | "SUSPENDED";
  workspaceId: string;
  workspaceName?: string;
  ready: boolean;
};

function DashboardWorkspace({ session }: { session: Session }) {
  const router = useRouter();
  const needsOnboarding = session.user.needsOnboarding === true;
  const { data, loading, error, refetch } =
    useFetchWithError<WorkspaceStatusResult>(
      needsOnboarding ? null : "/api/workspace/status",
    );
  useEffect(() => {
    if (needsOnboarding) router.replace("/onboarding/account-type");
  }, [needsOnboarding, router]);

  if (needsOnboarding) {
    return (
      <SimpleDashboardPageFrame>
        <div className="flex min-h-[40vh] flex-col items-center justify-center gap-4 py-12 text-center">
          <p className="text-sm text-muted-foreground">
            Finish account setup to unlock the overview.
          </p>
          <Link
            href="/onboarding/account-type"
            className="inline-flex min-h-11 items-center rounded-xl bg-primary px-6 text-sm font-semibold text-primary-foreground"
          >
            Continue setup
          </Link>
        </div>
      </SimpleDashboardPageFrame>
    );
  }
  if (error?.status === 401 || error?.status === 403) {
    return (
      <SimpleDashboardPageFrame>
        <div className="py-8">
          <WorkspaceAccessNotice status={error.status} />
        </div>
      </SimpleDashboardPageFrame>
    );
  }

  const workspaceNotice =
    !loading && error
      ? {
          message: `Workspace details are unavailable. ${customerErrorMessage(error)}${error.eventId ? ` Error ID: ${error.eventId}.` : ""}`,
          onRetry: refetch,
        }
      : !loading && data?.hasWorkspace && data.status !== "READY"
        ? {
            message:
              data.status === "PROVISIONING"
                ? "Workspace setup is still in progress."
                : data.status === "SUSPENDED"
                  ? "This workspace is suspended. Contact your administrator."
                  : "Workspace details are unavailable.",
            onRetry: refetch,
          }
        : null;

  return (
    <DashboardContent
      session={session}
      workspaceName={data?.workspaceName || data?.workspaceId}
      workspaceLoading={loading}
      workspaceNotice={workspaceNotice}
    />
  );
}

function DashboardContent({
  session,
  workspaceName,
  workspaceLoading,
  workspaceNotice,
}: {
  session: Session;
  workspaceName?: string;
  workspaceLoading?: boolean;
  workspaceNotice?: { message: string; onRetry: () => void } | null;
}) {
  const router = useRouter();
  const rawSearchParams = useSearchParams();
  const searchParams = useMemo(
    () => rawSearchParams ?? new URLSearchParams(),
    [rawSearchParams],
  );

  useEffect(() => {
    const isWelcome = searchParams?.get("welcome") === "1";
    if (!isWelcome) return;

    let cancelled = false;
    (async () => {
      try {
        const res = await fetch("/api/onboarding/status", {
          credentials: "include",
        });
        if (!res.ok) return;
        const data = await res.json();
        if (cancelled) return;
        if (data && data.isComplete === false) {
          router.replace("/dashboard/onboarding");
        }
      } catch {
        // Welcome toast still fires below.
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [searchParams, router]);

  const {
    data: reportsRaw,
    loading: reportsLoading,
    error: reportsError,
    refetch: refetchReports,
  } = useFetchWithError<{ reports: ReportWithSessionData[] }>(
    "/api/reports?limit=40",
  );

  const {
    loading: clientsLoading,
    error: clientsError,
    refetch: refetchClients,
  } = useFetchWithError<{
    clients: Array<{ id: string; name: string; createdAt: string }>;
  }>("/api/clients");

  const {
    data: inspectionsRaw,
    loading: inspectionsLoading,
    error: inspectionsError,
    refetch: refetchInspections,
  } = useFetchWithError<{ inspections: InspectionRow[] }>(
    "/api/inspections?limit=20&sort=recent",
  );

  // The lists above are capped pages for the rows on screen. The figures come
  // from here, and stay null rather than falling back to a list's length.
  const countsRead = useFetchWithError<HomeCounts>(
    "/api/dashboard/home-counts",
    undefined,
    { timeoutMs: TODAY_TIMEOUT_MS },
  );
  const counts =
    !countsRead.error && isHomeCounts(countsRead.data) ? countsRead.data : null;

  // RA-8494: money shows only once the totals say this person may see it, so a
  // slow or failed answer shows none. Invoices are not asked for before that.
  const mayViewMoney = counts?.mayViewMoney === true;
  const {
    data: invoicesRaw,
    loading: invoicesLoading,
    error: invoicesError,
    refetch: refetchInvoices,
  } = useFetchWithError<{ invoices: InvoiceRow[] }>(
    mayViewMoney ? "/api/invoices?limit=20" : null,
  );

  useEffect(() => {
    if (!session.user?.name) return;
    const key = "ra-dashboard-welcome";
    try {
      if (sessionStorage.getItem(key) === "1") return;
      sessionStorage.setItem(key, "1");
    } catch {
      // Private mode — still de-dupe this tick via toast id.
    }
    // Same first-visit links the welcome panel below recognises.
    const firstVisit =
      searchParams.get("welcome") === "1" ||
      searchParams.get("firstRun") === "1" ||
      searchParams.get("firstRun") === "tech";
    const greeting = firstVisit ? "Welcome" : "Welcome back";
    toast.success(`${greeting}, ${session.user.name.split(" ")[0]}!`, {
      id: "dashboard-welcome",
    });
  }, [session.user?.name, searchParams]);

  const model = useMemo(() => {
    const reports = reportsError ? [] : (reportsRaw?.reports ?? []);
    const inspections = inspectionsError
      ? []
      : (inspectionsRaw?.inspections ?? []);
    const invoices = invoicesError ? [] : (invoicesRaw?.invoices ?? []);

    const activeInspections = inspections.filter((i) =>
      isActiveInspectionStatus(i.status),
    );
    const outstandingInvoices = invoices.filter((i) =>
      isOutstandingInvoiceStatus(i.status),
    );
    const recentReports = [...reports]
      .sort(
        (a, b) =>
          new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime(),
      )
      .slice(0, 4);

    const listsLoaded = Boolean(reportsRaw && inspectionsRaw);
    const hasAnyWork =
      reports.length > 0 || inspections.length > 0 || invoices.length > 0;

    return {
      activeInspections,
      outstandingInvoices,
      recentReports,
      // Unknown until both lists are in, so a failed read is never "no work".
      knownEmpty: listsLoaded && !hasAnyWork,
      failures: [
        {
          label: "Reports",
          error: reportsError,
          loading: reportsLoading,
          retry: refetchReports,
        },
        {
          label: "Clients",
          error: clientsError,
          loading: clientsLoading,
          retry: refetchClients,
        },
        {
          label: "Inspections",
          error: inspectionsError,
          loading: inspectionsLoading,
          retry: refetchInspections,
        },
        {
          label: "Invoices",
          error: invoicesError,
          loading: invoicesLoading,
          retry: refetchInvoices,
        },
      ].filter((resource) => resource.error),
    };
  }, [
    reportsRaw,
    inspectionsRaw,
    invoicesRaw,
    reportsLoading,
    clientsLoading,
    inspectionsLoading,
    invoicesLoading,
    reportsError,
    clientsError,
    inspectionsError,
    invoicesError,
    refetchReports,
    refetchClients,
    refetchInspections,
    refetchInvoices,
  ]);

  const firstName = session.user?.name?.trim().split(/\s+/)[0] || undefined;

  return (
    <SimpleDashboardPageFrame>
      <div className="min-w-0 space-y-6 pb-[calc(4.5rem+env(safe-area-inset-bottom))] pt-2 sm:pt-4 md:pb-4">
        <div className="space-y-3 empty:hidden">
          <InboundJobAlert />
          <TechLicenceBanner />
          {(searchParams.get("welcome") === "1" ||
            searchParams.get("firstRun") === "1" ||
            searchParams.get("firstRun") === "tech") && (
            <BasicReportWithoutKeyCta variant="dark" />
          )}
        </div>

        {workspaceNotice && (
          <DashboardInlineNotice
            tone="warning"
            title="Workspace details"
            body={
              <>
                {workspaceNotice.message} Your jobs, reports, and invoices below
                still load from your account APIs.
              </>
            }
            action={
              <Button
                type="button"
                variant="outline"
                size="touch"
                onClick={workspaceNotice.onRetry}
              >
                Retry workspace details
              </Button>
            }
          />
        )}

        <Today
          firstName={firstName}
          workspaceName={workspaceName}
          workspaceLoading={workspaceLoading}
          role={(session.user as { role?: string }).role}
          counts={countsRead}
          hasAnyWork={model.knownEmpty ? false : undefined}
        />

        {/* RA-8665: the packs, near the top of the home page in both modes. */}
        <HomeAddons />

        <SimpleModeExploreBanner />

        {model.failures.length > 0 && (
          <DashboardLoadFailureList failures={model.failures} />
        )}

        <section aria-label="Quick actions">
          <div className="mb-2 flex flex-wrap items-center justify-between gap-3">
            <SectionLabel className="mb-0">Quick actions</SectionLabel>
            <Link
              href="/dashboard/inspections/schedule"
              className="inline-flex min-h-11 items-center gap-1.5 text-sm font-medium text-primary hover:underline"
            >
              <CalendarDays className="h-4 w-4" aria-hidden />
              Job schedule
            </Link>
          </div>
          <div className="grid grid-cols-2 gap-2 lg:grid-cols-4">
            {PRIMARY_ACTIONS.filter((a) => !a.money || mayViewMoney).map(
              ({ href, title, icon: Icon }) => (
                <Link
                  key={href}
                  href={href}
                  className="flex min-h-12 items-center gap-2 rounded-xl border border-border/80 bg-card px-3 text-sm font-medium text-foreground transition hover:border-primary/30"
                >
                  <Icon className="h-4 w-4 shrink-0 text-primary" aria-hidden />
                  {title}
                </Link>
              ),
            )}
          </div>
        </section>

        <div className="grid gap-6 xl:grid-cols-12">
          <DashboardPanel className="xl:col-span-7">
            <CompactHeader
              title="Open jobs"
              href="/dashboard/inspections"
              link="All jobs"
            />
            {inspectionsError && (
              <p className="mb-3 text-sm text-muted-foreground">
                Jobs are unavailable. Retry to check your records.
              </p>
            )}
            {inspectionsLoading ? (
              <RowsSkeleton rows={5} />
            ) : model.activeInspections.length === 0 ? (
              inspectionsError ? null : (
                <EmptyBlock
                  title={
                    model.knownEmpty
                      ? "No jobs on the board yet"
                      : "Nothing waiting"
                  }
                  body={
                    model.knownEmpty
                      ? "Capture the site first. The report and invoice follow from that record."
                      : "Start an inspection when you arrive on site."
                  }
                  href="/dashboard/inspections/new"
                  label="New inspection"
                />
              )
            ) : (
              <ul className="divide-y divide-border">
                {model.activeInspections.slice(0, 6).map((job) => (
                  <CompactRow
                    key={job.id}
                    href={`/dashboard/inspections/${job.id}`}
                    title={
                      job.propertyAddress ||
                      job.inspectionNumber ||
                      "Inspection"
                    }
                    detail={`Job ${job.inspectionNumber ?? ""} · ${timeAgo(new Date(job.createdAt))}`}
                    status={job.status}
                    words={statusWords(job.status)}
                  />
                ))}
              </ul>
            )}
          </DashboardPanel>

          <div className="min-w-0 space-y-6 xl:col-span-5">
            {mayViewMoney && (
              <DashboardPanel>
                <CompactHeader
                  title="Unpaid invoices"
                  href="/dashboard/invoices"
                  link="All invoices"
                />
                {invoicesError ? (
                  <p className="text-sm text-muted-foreground">
                    Invoices are unavailable. Payment status could not be
                    checked.
                  </p>
                ) : invoicesLoading || !invoicesRaw ? (
                  <RowsSkeleton rows={2} />
                ) : model.outstandingInvoices.length === 0 ? (
                  <p className="text-sm text-muted-foreground">
                    No invoices waiting on payment.
                  </p>
                ) : (
                  <ul className="divide-y divide-border">
                    {model.outstandingInvoices.slice(0, 5).map((invoice) => (
                      <CompactRow
                        key={invoice.id}
                        href={`/dashboard/invoices/${invoice.id}`}
                        title={invoice.invoiceNumber || "Invoice"}
                        detail={invoice.customerName || "Client"}
                        status={invoice.status}
                        words={getStatusConfig(invoice.status).label}
                      />
                    ))}
                  </ul>
                )}
              </DashboardPanel>
            )}

            <DashboardPanel>
              <CompactHeader
                title="Recent reports"
                href="/dashboard/reports"
                link="View all"
              />
              {reportsLoading ? (
                <RowsSkeleton rows={3} />
              ) : reportsError ? (
                <p className="text-sm text-muted-foreground">
                  Reports are unavailable. Retry to check your records.
                </p>
              ) : model.recentReports.length === 0 ? (
                <EmptyBlock
                  title="No reports yet"
                  body="Write the first report from what you captured on site."
                  href="/dashboard/reports/new"
                  label="Create the first report"
                />
              ) : (
                <ul className="divide-y divide-border">
                  {model.recentReports.map((report) => {
                    const sessions = report.fanOutSessions?.length ?? 0;
                    const retries = report.evaluatorScores?.retryCount ?? 0;
                    return (
                      <CompactRow
                        key={report.id}
                        href={`/dashboard/reports/${report.id}`}
                        title={report.title}
                        detail={
                          <>
                            {report.clientName}
                            {sessions > 0 && ` · ${sessions} sessions`}
                            {retries > 0 && ` · ${retries} retries`}
                            {report.evaluatorScores != null && (
                              <EvaluatorScoreBadge
                                scores={report.evaluatorScores}
                              />
                            )}
                            {report.phases && report.phases.length > 0 && (
                              <span className="mt-1 flex gap-0.5">
                                {report.phases.map((phase) => (
                                  <span
                                    key={phase.phase}
                                    title={phase.label}
                                    className={cn(
                                      "h-1.5 flex-1 rounded-sm",
                                      phase.completed
                                        ? "bg-primary"
                                        : "bg-muted",
                                    )}
                                  />
                                ))}
                              </span>
                            )}
                          </>
                        }
                        status={report.status}
                        words={statusWords(report.status)}
                      />
                    );
                  })}
                </ul>
              )}
            </DashboardPanel>
          </div>
        </div>

        <nav
          aria-label="Field shortcuts"
          className="fixed inset-x-0 bottom-0 z-30 grid grid-cols-3 border-t border-border bg-background/95 px-2 pb-[max(0.5rem,env(safe-area-inset-bottom))] pt-2 shadow-[0_-4px_24px_rgba(0,0,0,0.06)] backdrop-blur-md dark:shadow-[0_-4px_24px_rgba(0,0,0,0.35)] md:hidden"
        >
          <Link
            href="/dashboard/inspections"
            className="flex min-h-12 flex-col items-center justify-center gap-0.5 rounded-lg text-[11px] font-medium text-foreground active:bg-muted/60"
          >
            <ClipboardCheck className="h-5 w-5 text-primary" aria-hidden />
            Jobs
          </Link>
          <Link
            href="/dashboard/field"
            className="flex min-h-12 flex-col items-center justify-center gap-0.5 rounded-lg text-[11px] font-medium text-foreground active:bg-muted/60"
          >
            <MapPin className="h-5 w-5 text-primary" aria-hidden />
            Field
          </Link>
          <Link
            href="/dashboard/reports/new"
            className="flex min-h-12 flex-col items-center justify-center gap-0.5 rounded-lg text-[11px] font-medium text-foreground active:bg-muted/60"
          >
            <FileText className="h-5 w-5 text-primary" aria-hidden />
            Report
          </Link>
        </nav>
      </div>
    </SimpleDashboardPageFrame>
  );
}

function CompactHeader({
  title,
  href,
  link,
}: {
  title: string;
  href: string;
  link: string;
}) {
  return (
    <div className="mb-1 flex items-center justify-between gap-3">
      <h2 className="text-base font-semibold text-foreground">{title}</h2>
      <Link
        href={href}
        className="inline-flex min-h-11 items-center text-sm font-medium text-primary hover:underline"
      >
        {link}
      </Link>
    </div>
  );
}

function RowsSkeleton({ rows }: { rows: number }) {
  return (
    <div className="space-y-2" aria-busy>
      {Array.from({ length: rows }, (_, i) => (
        <LineSkeleton key={i} className="h-12 w-full" />
      ))}
    </div>
  );
}

/** One record: where it is, what it is, and its status in plain words. */
function CompactRow({
  href,
  title,
  detail,
  status,
  words,
  className,
}: {
  href: string;
  title: string;
  detail: ReactNode;
  status: string;
  words: string;
  className?: string;
}) {
  return (
    <li className={cn("min-w-0", className)}>
      <Link
        href={href}
        className="flex min-h-12 items-center justify-between gap-3 py-2"
      >
        <span className="min-w-0">
          <span className="block truncate text-sm font-medium text-foreground">
            {title}
          </span>
          <span className="block truncate text-xs text-muted-foreground">
            {detail}
          </span>
        </span>
        <span
          className={cn(
            "shrink-0 rounded px-2 py-0.5 text-xs font-medium",
            statusTone(status),
          )}
        >
          {words}
        </span>
      </Link>
    </li>
  );
}

function SectionLabel({
  children,
  className,
}: {
  children: ReactNode;
  className?: string;
}) {
  return (
    <h2
      className={cn(
        "mb-2 text-sm font-semibold text-muted-foreground",
        className,
      )}
    >
      {children}
    </h2>
  );
}

function EmptyBlock({
  title,
  body,
  href,
  label,
}: {
  title: string;
  body: string;
  href: string;
  label: string;
}) {
  return (
    <div className="py-2">
      <p className="text-sm font-medium text-foreground">{title}</p>
      <p className="mt-1 max-w-md text-sm text-muted-foreground">{body}</p>
      <Link
        href={href}
        className="mt-3 inline-flex min-h-11 items-center text-sm font-medium text-primary hover:underline"
      >
        {label}
      </Link>
    </div>
  );
}
