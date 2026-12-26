"use client";

import { useState, useMemo, useEffect, useRef } from "react";
import Link from "next/link";
import { useFetch } from "@/lib/hooks/useFetch";
import { useMobilePullRefreshHandler } from "@/components/mobile/MobilePullToRefresh";
import { DashboardListErrorBanner } from "@/components/dashboard/DashboardListErrorBanner";
import type { ParsedApiError } from "@/lib/client/parse-api-error";
import { apiErrorMessage } from "@/lib/api-error-message";
import { useRouter, useSearchParams } from "next/navigation";
import { MAX_SEARCH_LENGTH } from "@/lib/search-utils";
import { isActiveInspectionStatus } from "@/lib/inspections/active-status";
import { useSession } from "next-auth/react";
import toast from "react-hot-toast";
import {
  Plus,
  Search,
  ClipboardCheck,
  MapPin,
  Calendar,
  ChevronRight,
  Loader2,
  Droplets,
  Thermometer,
  Camera,
  AlertTriangle,
  Trash2,
  Download,
  FileText,
} from "lucide-react";
import { cn } from "@/lib/utils";
import { DeleteConfirmationDialog } from "@/components/DeleteConfirmationDialog";
import { EmptyState } from "@/components/EmptyState";
import { DashboardListPageHeader } from "@/app/dashboard/components/DashboardListPageHeader";
import { SimpleDashboardPageFrame } from "@/app/dashboard/components/SimpleDashboardPageFrame";
import {
  formatEnvironmentalValue,
  latestEnvironmentalReading,
  type EnvironmentalReading,
} from "@/lib/inspections/latest-environmental-reading";
import {
  ATTENDANCE_NOT_RECORDED_LABEL,
  formatAttendanceDateEnAu,
} from "@/lib/inspections/format-attendance-date";

interface Inspection {
  id: string;
  inspectionNumber: string;
  jobNumber?: string | null;
  claimNumber?: string | null;
  insuredName?: string | null;
  propertyAddress: string;
  propertyPostcode: string;
  technicianName: string | null;
  // The assigned technician (Inspection.technicianId); null when unassigned.
  technicianId: string | null;
  status: string;
  inspectionDate: string | null;
  createdAt: string;
  submittedAt: string | null;
  processedAt: string | null;
  moistureReadings: { id: string }[];
  affectedAreas: { id: string }[];
  // RA-7744: GET /api/inspections returns a LIST of readings.
  environmentalData: EnvironmentalReading[] | EnvironmentalReading | null;
  classifications: { category: string; class: string }[];
  photos: { id: string }[];
}

const STATUS_CONFIG: Record<
  string,
  { label: string; color: string; bg: string }
> = {
  DRAFT: {
    label: "Draft",
    color: "text-neutral-600 dark:text-slate-400",
    bg: "bg-neutral-100 dark:bg-slate-800",
  },
  SUBMITTED: {
    label: "Submitted",
    color: "text-blue-600 dark:text-blue-400",
    bg: "bg-blue-50 dark:bg-blue-900/30",
  },
  PROCESSING: {
    label: "Processing",
    color: "text-amber-700 dark:text-amber-400",
    bg: "bg-amber-50 dark:bg-amber-900/30",
  },
  CLASSIFIED: {
    label: "Classified",
    color: "text-purple-600 dark:text-purple-400",
    bg: "bg-purple-50 dark:bg-purple-900/30",
  },
  SCOPED: {
    label: "Scoped",
    color: "text-indigo-600 dark:text-indigo-400",
    bg: "bg-indigo-50 dark:bg-indigo-900/30",
  },
  ESTIMATED: {
    label: "Estimated",
    color: "text-teal-600 dark:text-teal-400",
    bg: "bg-teal-50 dark:bg-teal-900/30",
  },
  COMPLETED: {
    label: "Completed",
    color: "text-success",
    bg: "bg-emerald-50 dark:bg-emerald-900/30",
  },
  REJECTED: {
    label: "Rejected",
    color: "text-destructive",
    bg: "bg-red-50 dark:bg-red-900/30",
  },
  IN_BILLING: {
    label: "In billing",
    color: "text-brand-harbour-700 dark:text-brand-harbour-400",
    bg: "bg-brand-harbour-50 dark:bg-brand-harbour-900/30",
  },
  CLOSED: {
    label: "Closed",
    color: "text-success",
    bg: "bg-emerald-50 dark:bg-emerald-900/30",
  },
  ARCHIVED: {
    label: "Archived",
    color: "text-neutral-600 dark:text-slate-400",
    bg: "bg-neutral-100 dark:bg-slate-800",
  },
};

/** A status this page has no badge for reads as itself, never as Draft. */
function statusBadge(status: string) {
  return (
    STATUS_CONFIG[status] ?? {
      label: status,
      color: "text-neutral-600 dark:text-slate-400",
      bg: "bg-neutral-100 dark:bg-slate-800",
    }
  );
}

export default function InspectionsPage() {
  const router = useRouter();
  const { data: session, status: sessionStatus } = useSession();
  const currentUserId = session?.user?.id;
  // RA-8022: the dashboard's Active Inspections card links here with
  // ?status=active. Asked of the server, because the list is paged and a
  // filter over one page would undercount.
  const searchParams = useSearchParams();
  // The URL owns this filter, and nothing else holds it, so Back, a refresh and
  // a shared link all agree with what is on screen. Anything but `active` or a
  // known status is ignored.
  const statusParam = searchParams.get("status") ?? "";
  const activeOnly = statusParam === "active";
  const statusFilter =
    activeOnly || Object.hasOwn(STATUS_CONFIG, statusParam) ? statusParam : "";
  const setStatusFilter = (next: string) => {
    router.replace(
      next
        ? `/dashboard/inspections?status=${encodeURIComponent(next)}`
        : "/dashboard/inspections",
    );
  };
  // D-028: a technician (role USER) works their own jobs, so ask for those
  // (assigned to them, plus unassigned). Wait for the session: fetching the
  // unscoped list first would flash every job in the workspace.
  const [searchTerm, setSearchTerm] = useState("");
  const [dateFrom, setDateFrom] = useState("");
  const [dateTo, setDateTo] = useState("");
  // The initial list only holds one page, so a typed search also goes to the server;
  // otherwise an older job is never found. Debounced to spare the API.
  const [serverSearch, setServerSearch] = useState("");
  useEffect(() => {
    const timer = setTimeout(() => setServerSearch(searchTerm.trim()), 300);
    return () => clearTimeout(timer);
  }, [searchTerm]);
  const listParams = new URLSearchParams();
  // Sent to the server, with or without a search, so the filter covers every
  // job and not just the newest page.
  if (statusFilter) listParams.set("status", statusFilter);
  if (serverSearch) listParams.set("search", serverSearch);
  const dateFiltered = Boolean(dateFrom || dateTo);
  const serverFiltered = Boolean(serverSearch || (statusFilter && !activeOnly));
  if (serverFiltered || dateFiltered) listParams.set("limit", "100");
  const inspectionsUrl =
    sessionStatus === "loading"
      ? null
      : session?.user?.role === "USER"
        ? `/api/inspections?assignee=me${listParams.size ? `&${listParams}` : ""}`
        : `/api/inspections${listParams.size ? `?${listParams}` : ""}`;
  type JobsPage = { inspections: Inspection[]; nextCursor?: string | null };
  const {
    data: inspectionsData,
    loading: fetchLoading,
    error: fetchError,
    refetch: refetchInspections,
    refresh: refreshInspections,
  } = useFetch<JobsPage>(inspectionsUrl);
  // A delete can finish after the filters changed. Refetch what is on screen
  // now, never the list it started from.
  const refetchLatest = useRef(refetchInspections);
  refetchLatest.current = refetchInspections;
  // Until the request for a new URL starts, useFetch still holds the old rows.
  const [requestedUrl, setRequestedUrl] = useState(inspectionsUrl);
  const loading =
    fetchLoading || sessionStatus === "loading" || requestedUrl !== inspectionsUrl;
  const listError: ParsedApiError | null = fetchError
    ? { code: "UNKNOWN", message: fetchError, status: 0 }
    : null;
  const [extraInspections, setExtraInspections] = useState<Inspection[]>([]);
  const [moreCursor, setMoreCursor] = useState<string | null | undefined>();
  const [loadingMore, setLoadingMore] = useState(false);
  const [loadMoreFailed, setLoadMoreFailed] = useState(false);
  const moreRequest = useRef<AbortController | null>(null);
  useMobilePullRefreshHandler(async () => {
    moreRequest.current?.abort();
    setLoadingMore(false);
    setLoadMoreFailed(false);
    setExtraInspections([]);
    setMoreCursor(undefined);
    return (await refreshInspections())
      ? { kind: "updated", message: "Inspections updated" }
      : { kind: "error", message: "Could not refresh inspections. Try again." };
  });
  // The data on screen when the URL last changed. Until useFetch replaces it,
  // its cursor belongs to the previous query and must not be followed.
  const staleData = useRef<JobsPage | null>(null);
  const latestData = useRef(inspectionsData);
  latestData.current = inspectionsData;
  useEffect(() => {
    setRequestedUrl(inspectionsUrl);
    staleData.current = latestData.current;
    setExtraInspections([]);
    setMoreCursor(undefined);
    setLoadingMore(false);
    setLoadMoreFailed(false);
    // A selection made on the previous results must never reach a delete.
    setSelectedIds(new Set());
    return () => moreRequest.current?.abort();
  }, [inspectionsUrl]);

  const cursor =
    moreCursor !== undefined ? moreCursor : inspectionsData?.nextCursor ?? null;
  // Rows on screen cannot supply pill counts while a filter or another page
  // hides some jobs, so every status is offered without a number.
  const countsIncomplete = serverFiltered || Boolean(cursor);
  const inspections = useMemo(() => {
    const seen = new Set<string>();
    return [...(inspectionsData?.inspections ?? []), ...extraInspections].filter(
      ({ id }) => {
        if (seen.has(id)) return false;
        seen.add(id);
        return true;
      },
    );
  }, [inspectionsData, extraInspections]);

  const loadMore = async () => {
    if (!inspectionsUrl || !cursor || loadingMore) return;
    setLoadMoreFailed(false);
    const controller = new AbortController();
    moreRequest.current = controller;
    setLoadingMore(true);
    try {
      const response = await fetch(
        `${inspectionsUrl}${inspectionsUrl.includes("?") ? "&" : "?"}cursor=${encodeURIComponent(cursor)}`,
        { credentials: "include", signal: controller.signal },
      );
      if (!response.ok) throw new Error("Failed to load jobs");
      const page: JobsPage = await response.json();
      if (controller.signal.aborted) return;
      if (!Array.isArray(page.inspections)) throw new Error("Invalid jobs page");
      setExtraInspections((previous) => [...previous, ...page.inspections]);
      setMoreCursor(page.nextCursor ?? null);
    } catch {
      if (!controller.signal.aborted) {
        setLoadMoreFailed(true);
        toast.error("Could not load more jobs. Try again.");
      }
    } finally {
      if (!controller.signal.aborted) setLoadingMore(false);
    }
  };
  const [exporting, setExporting] = useState(false);
  const [selectedIds, setSelectedIds] = useState<Set<string>>(new Set());
  const [deleting, setDeleting] = useState(false);
  const [deleteDialogOpen, setDeleteDialogOpen] = useState(false);
  const [deleteTarget, setDeleteTarget] = useState<{
    type: "single" | "bulk";
    id?: string;
    /** The jobs the dialog counted. A search settling must not change them. */
    ids?: string[];
  } | null>(null);

  // Data fetching handled by useFetch above — auto-fetches on mount + abort on unmount

  const filtered = useMemo(() => {
    // Rows kept from the previous request are not this request's answer, and
    // must not be selectable for a bulk delete while they are hidden.
    if (loading || fetchError) return [];
    const search = searchTerm.trim().toLowerCase();
    const fromDate = dateFrom ? new Date(dateFrom) : null;
    const toDate = dateTo ? new Date(dateTo + "T23:59:59.999") : null;
    return inspections.filter((insp) => {
      // The server also matches client names, which it does not send back, so
      // its answer stands once it has searched for exactly this text.
      const matchesSearch =
        !search ||
        search === serverSearch.toLowerCase() ||
        [
          insp.inspectionNumber,
          insp.jobNumber,
          insp.claimNumber,
          insp.insuredName,
          insp.propertyAddress,
          insp.technicianName,
        ].some((value) => value?.toLowerCase().includes(search));
      const matchesStatus =
        !statusFilter ||
        (activeOnly
          ? isActiveInspectionStatus(insp.status)
          : insp.status === statusFilter);
      const inspDate = insp.inspectionDate
        ? new Date(insp.inspectionDate)
        : null;
      const matchesFrom =
        !fromDate || (inspDate !== null && inspDate >= fromDate);
      const matchesTo = !toDate || (inspDate !== null && inspDate <= toDate);
      return matchesSearch && matchesStatus && matchesFrom && matchesTo;
    });
  }, [loading, fetchError, inspections, searchTerm, serverSearch, statusFilter, activeOnly, dateFrom, dateTo]);

  // The API cannot filter by inspection date, so while a date filter is set, keep fetching pages (up to 500 rows) before filtering.
  const MAX_DATE_SCAN_ROWS = 500;
  const dateScanCapped =
    Boolean(dateFiltered && cursor) &&
    inspections.length >= MAX_DATE_SCAN_ROWS;
  useEffect(() => {
    if (
      dateFiltered &&
      cursor &&
      !loading &&
      inspectionsData !== staleData.current &&
      !loadingMore &&
      !loadMoreFailed &&
      inspections.length < MAX_DATE_SCAN_ROWS
    ) {
      void loadMore();
    }
    // loadMore is recreated each render; the guards above stop any loop.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [dateFiltered, cursor, loading, inspectionsData, loadingMore, loadMoreFailed, inspections.length]);

  // Bulk actions reach only what is on screen: a selection a filter has since
  // hidden must not be deleted unseen.
  const visibleSelectedIds = useMemo(
    () => filtered.filter((i) => selectedIds.has(i.id)).map((i) => i.id),
    [filtered, selectedIds],
  );

  const statusCounts = useMemo(() => {
    const counts: Record<string, number> = {};
    inspections.forEach((i) => {
      counts[i.status] = (counts[i.status] || 0) + 1;
    });
    return counts;
  }, [inspections]);

  const toggleSelect = (id: string) => {
    setSelectedIds((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };

  const toggleSelectAll = () => {
    if (visibleSelectedIds.length === filtered.length) {
      setSelectedIds(new Set());
    } else {
      setSelectedIds(new Set(filtered.map((i) => i.id)));
    }
  };

  const handleDeleteOne = (e: React.MouseEvent, id: string) => {
    e.stopPropagation();
    setDeleteTarget({ type: "single", id });
    setDeleteDialogOpen(true);
  };

  const handleDeleteSelected = () => {
    if (visibleSelectedIds.length === 0) return;
    setDeleteTarget({ type: "bulk", ids: visibleSelectedIds });
    setDeleteDialogOpen(true);
  };

  const performDelete = async () => {
    if (!deleteTarget) return;

    try {
      setDeleting(true);
      if (deleteTarget.type === "single" && deleteTarget.id) {
        const res = await fetch(`/api/inspections/${deleteTarget.id}`, {
          method: "DELETE",
        });
        if (res.ok) {
          setSelectedIds((prev) => {
            const next = new Set(prev);
            next.delete(deleteTarget.id!);
            return next;
          });
          moreRequest.current?.abort();
          setLoadingMore(false);
          setExtraInspections([]);
          setMoreCursor(undefined);
          toast.success("Inspection deleted");
          refetchLatest.current();
        } else {
          const data = await res.json().catch(() => ({}));
          toast.error(apiErrorMessage(data) || "Failed to delete inspection");
        }
      } else if (deleteTarget.type === "bulk" && deleteTarget.ids) {
        const res = await fetch("/api/inspections/bulk-delete", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ ids: deleteTarget.ids }),
        });
        const data = await res.json().catch(() => ({}));
        if (res.ok && data.success) {
          moreRequest.current?.abort();
          setLoadingMore(false);
          setExtraInspections([]);
          setMoreCursor(undefined);
          setSelectedIds(new Set());
          toast.success(
            `${data.deletedCount ?? deleteTarget.ids.length} inspection(s) deleted`,
          );
          refetchLatest.current();
        } else {
          toast.error(apiErrorMessage(data) || "Failed to delete inspections");
        }
      }
    } catch {
      toast.error("Failed to delete inspection(s)");
    } finally {
      setDeleting(false);
      setDeleteTarget(null);
    }
  };

  const handleExport = async () => {
    setExporting(true);
    try {
      const params = new URLSearchParams();
      if (dateFrom) params.set("from", dateFrom);
      if (dateTo) params.set("to", dateTo);
      if (statusFilter && statusFilter !== "ALL")
        params.set("status", statusFilter);
      const res = await fetch(`/api/inspections/export?${params}`);
      if (!res.ok) {
        const data = await res.json().catch(() => null);
        toast.error(apiErrorMessage(data) || "Failed to export inspections");
        return;
      }
      const blob = await res.blob();
      const url = URL.createObjectURL(blob);
      const a = document.createElement("a");
      a.href = url;
      a.download = `inspections-${new Date().toISOString().slice(0, 10)}.csv`;
      document.body.appendChild(a);
      a.click();
      a.remove();
      URL.revokeObjectURL(url);
    } catch {
      toast.error("Export failed");
    } finally {
      setExporting(false);
    }
  };

  return (
    <SimpleDashboardPageFrame className="space-y-6 pb-10 pt-2">
      <DashboardListPageHeader
        eyebrow="Simple workspace"
        title="Inspections"
        description="Capture the site, classify damage, and link each job to reports and billing."
        icon={<ClipboardCheck className="text-brand-harbour-500" size={28} aria-hidden />}
        primaryAction={
          <button
            type="button"
            onClick={() => router.push("/dashboard/inspections/new")}
            className="flex min-h-11 w-full items-center justify-center gap-2 rounded-lg bg-gradient-to-r from-blue-600 to-brand-harbour-600 px-4 py-2.5 font-medium text-white transition-all duration-200 hover:scale-[1.02] hover:from-blue-600 hover:to-brand-harbour-600 hover:shadow-lg hover:shadow-blue-500/30 active:scale-[0.98] sm:w-auto"
          >
            <Plus size={18} aria-hidden />
            New inspection
          </button>
        }
        secondaryLinks={[
          { href: "/dashboard", label: "Overview" },
          { href: "/dashboard/inspections/intake", label: "Log a job" },
          { href: "/dashboard/inspections/schedule", label: "Schedule" },
          { href: "/dashboard/field", label: "Field capture" },
          { href: "/dashboard/reports", label: "Reports" },
        ]}
      />

      {/* Status Filter Pills */}
      <div className="flex flex-wrap gap-2">
        <button
          onClick={() => setStatusFilter("")}
          className={cn(
            "px-3 py-1.5 rounded-full text-xs font-medium transition-all",
            !statusFilter
              ? "bg-brand-harbour-500 text-white"
              : "bg-neutral-100 dark:bg-slate-800 text-neutral-600 dark:text-slate-400 hover:bg-neutral-200 dark:hover:bg-slate-700",
          )}
        >
          All{activeOnly || countsIncomplete ? "" : ` (${inspections.length})`}
        </button>
        {activeOnly && (
          <button
            type="button"
            onClick={() => setStatusFilter("")}
            className="px-3 py-1.5 rounded-full text-xs font-medium transition-all bg-brand-harbour-500 text-white"
          >
            Active
          </button>
        )}
        {Object.entries(STATUS_CONFIG).map(([key, cfg]) =>
          countsIncomplete || statusCounts[key] ? (
            <button
              key={key}
              onClick={() => setStatusFilter(statusFilter === key ? "" : key)}
              className={cn(
                "px-3 py-1.5 rounded-full text-xs font-medium transition-all",
                statusFilter === key
                  ? "bg-brand-harbour-500 text-white"
                  : cn(cfg.bg, cfg.color, "hover:opacity-80"),
              )}
            >
              {countsIncomplete ? cfg.label : `${cfg.label} (${statusCounts[key]})`}
            </button>
          ) : null,
        )}
      </div>

      {/* Search and Date Filters */}
      <div className="flex flex-col gap-3">
        <div className="relative">
          <Search
            size={18}
            className="absolute left-3 top-1/2 -translate-y-1/2 text-neutral-600 dark:text-neutral-400"
          />
          <input
            type="text"
            aria-label="Search inspections"
            placeholder="Search by inspection number, job number, claim number, client, address or technician..."
            value={searchTerm}
            maxLength={MAX_SEARCH_LENGTH}
            onChange={(e) => setSearchTerm(e.target.value)}
            className="w-full pl-10 pr-4 py-2.5 rounded-lg border border-neutral-200 dark:border-slate-700 bg-white dark:bg-slate-900 text-neutral-900 dark:text-white placeholder:text-neutral-600 dark:placeholder:text-neutral-400 focus:ring-2 focus:ring-brand-harbour-500/50 focus:border-brand-harbour-500 outline-none transition-all"
          />
          {searchTerm.length >= MAX_SEARCH_LENGTH && (
            <p
              role="status"
              className="absolute left-0 top-full mt-1 text-xs text-neutral-600 dark:text-slate-400"
            >
              Search is limited to {MAX_SEARCH_LENGTH} characters.
            </p>
          )}
        </div>
        <div className="flex flex-wrap items-center gap-3">
          <div className="flex items-center gap-2">
            <label htmlFor="inspections-date-from" className="text-xs font-medium text-neutral-600 dark:text-slate-400 whitespace-nowrap">
              From
            </label>
            <input
              id="inspections-date-from"
              type="date"
              value={dateFrom}
              onChange={(e) => setDateFrom(e.target.value)}
              className="px-3 py-2 rounded-lg border border-neutral-200 dark:border-slate-700 bg-white dark:bg-slate-900 text-neutral-900 dark:text-white text-sm focus:ring-2 focus:ring-brand-harbour-500/50 focus:border-brand-harbour-500 outline-none transition-all"
            />
          </div>
          <div className="flex items-center gap-2">
            <label htmlFor="inspections-date-to" className="text-xs font-medium text-neutral-600 dark:text-slate-400 whitespace-nowrap">
              To
            </label>
            <input
              id="inspections-date-to"
              type="date"
              value={dateTo}
              onChange={(e) => setDateTo(e.target.value)}
              className="px-3 py-2 rounded-lg border border-neutral-200 dark:border-slate-700 bg-white dark:bg-slate-900 text-neutral-900 dark:text-white text-sm focus:ring-2 focus:ring-brand-harbour-500/50 focus:border-brand-harbour-500 outline-none transition-all"
            />
          </div>
          {(dateFrom || dateTo) && (
            <button
              type="button"
              onClick={() => {
                setDateFrom("");
                setDateTo("");
              }}
              className="text-xs text-neutral-600 dark:text-neutral-400 hover:text-neutral-600 dark:hover:text-slate-300 transition-colors"
            >
              Clear dates
            </button>
          )}
          <div className="ml-auto">
            <button
              type="button"
              onClick={handleExport}
              disabled={exporting}
              className="inline-flex items-center gap-2 px-3 py-2 rounded-lg text-sm font-medium bg-neutral-100 dark:bg-slate-800 text-neutral-700 dark:text-slate-300 hover:bg-neutral-200 dark:hover:bg-slate-700 disabled:opacity-50 transition-colors"
            >
              {exporting ? (
                <Loader2 size={14} className="animate-spin" />
              ) : (
                <Download size={14} />
              )}
              Export CSV
            </button>
          </div>
        </div>
      </div>

      {/* Bulk actions */}
      {filtered.length > 0 && (
        <div className="flex flex-wrap items-center gap-3">
          <label className="flex items-center gap-2 cursor-pointer text-sm text-neutral-600 dark:text-slate-400">
            <input
              type="checkbox"
              checked={
                visibleSelectedIds.length === filtered.length &&
                filtered.length > 0
              }
              onChange={toggleSelectAll}
              className="rounded border-neutral-300 dark:border-slate-600 text-brand-harbour-500 focus:ring-brand-harbour-500"
            />
            Select all ({filtered.length})
          </label>
          {visibleSelectedIds.length > 0 && (
            <button
              type="button"
              onClick={handleDeleteSelected}
              disabled={deleting}
              className="inline-flex items-center gap-2 px-3 py-1.5 rounded-lg text-sm font-medium bg-destructive-subtle text-destructive-subtle-foreground hover:bg-destructive-subtle dark:hover:bg-red-900/30 disabled:opacity-50"
            >
              {deleting ? (
                <Loader2 size={14} className="animate-spin" />
              ) : (
                <Trash2 size={14} />
              )}
              Delete selected ({visibleSelectedIds.length})
            </button>
          )}
        </div>
      )}

      {/* Fetch error */}
      {listError && !loading && (
        <DashboardListErrorBanner
          resourceLabel="inspections"
          error={listError}
          onRetry={refetchInspections}
        />
      )}

      {/* Results */}
      {listError && !loading ? null : loading || (filtered.length === 0 && dateFiltered && loadingMore) ? (
        <div className="flex items-center justify-center py-20">
          <Loader2 className="animate-spin text-brand-harbour-500" size={32} />
        </div>
      ) : filtered.length === 0 ? (
        <EmptyState
          icon={<ClipboardCheck size={40} aria-hidden />}
          title={
            (inspections.length === 0 && !searchTerm.trim() && !statusFilter)
              ? "No inspections yet"
              : cursor
                ? "No matches in the jobs checked so far"
                : "No matching inspections"
          }
          description={
            (inspections.length === 0 && !searchTerm.trim() && !statusFilter)
              ? "Create your first National Inspection Report"
              : cursor
                ? "Load more to check older jobs, or adjust your filters"
                : "Try adjusting your search or filters"
          }
          primaryAction={
            (inspections.length === 0 && !searchTerm.trim() && !statusFilter)
              ? {
                  label: "New Inspection",
                  onClick: () => router.push("/dashboard/inspections/new"),
                }
              : undefined
          }
        />
      ) : (
        <div className="space-y-3">
          {filtered.map((insp) => {
            const status = statusBadge(insp.status);
            const classification = insp.classifications?.[0];
            return (
              <div
                key={insp.id}
                onClick={() => router.push(`/dashboard/inspections/${insp.id}`)}
                className={cn(
                  "w-full text-left p-4 rounded-xl border cursor-pointer transition-all duration-200 group flex items-start gap-3",
                  selectedIds.has(insp.id)
                    ? "border-brand-harbour-400 dark:border-brand-harbour-600 bg-brand-harbour-50/50 dark:bg-brand-harbour-900/20"
                    : "border-neutral-200 dark:border-slate-700/50 bg-white dark:bg-slate-900/50 hover:bg-neutral-50 dark:hover:bg-slate-800/50 hover:border-brand-harbour-300 dark:hover:border-brand-harbour-800 hover:shadow-md",
                )}
              >
                <input
                  type="checkbox"
                  checked={selectedIds.has(insp.id)}
                  onChange={() => toggleSelect(insp.id)}
                  onClick={(e) => e.stopPropagation()}
                  className="mt-1 rounded border-neutral-300 dark:border-slate-600 text-brand-harbour-500 focus:ring-brand-harbour-500"
                />
                <div className="flex-1 min-w-0">
                  <div className="flex items-center gap-3 mb-1">
                    <Link
                      href={`/dashboard/inspections/${insp.id}`}
                      onClick={(e) => e.stopPropagation()}
                      className="font-mono text-sm font-semibold text-brand-harbour-700 dark:text-brand-harbour-400 rounded focus-visible:ring-2 focus-visible:ring-brand-harbour-500 focus-visible:outline-none hover:underline"
                    >
                      {insp.jobNumber ?? insp.inspectionNumber}
                      {insp.jobNumber && (
                        <span className="block text-xs font-normal text-neutral-500 dark:text-slate-400">
                          {insp.inspectionNumber}
                        </span>
                      )}
                    </Link>
                    <span
                      className={cn(
                        "px-2 py-0.5 rounded-full text-xs font-medium",
                        status.bg,
                        status.color,
                      )}
                    >
                      {status.label}
                    </span>
                    {classification && (
                      <span className="px-2 py-0.5 rounded-full text-xs font-medium bg-warning-subtle text-warning-subtle-foreground">
                        Cat {classification.category} / Class{" "}
                        {classification.class}
                      </span>
                    )}
                  </div>
                  <div className="flex items-center gap-1.5 text-neutral-900 dark:text-white font-medium">
                    <MapPin
                      size={14}
                      className="text-neutral-600 dark:text-neutral-400 flex-shrink-0"
                    />
                    <span className="truncate">{insp.propertyAddress}</span>
                    <span className="text-neutral-600 dark:text-slate-500 text-sm">
                      ({insp.propertyPostcode})
                    </span>
                  </div>
                  <div className="flex items-center gap-4 mt-2 text-xs text-neutral-600 dark:text-slate-400">
                    <span className="flex items-center gap-1">
                      <Calendar size={12} />
                      {formatAttendanceDateEnAu(insp.inspectionDate) ??
                        ATTENDANCE_NOT_RECORDED_LABEL}
                    </span>
                    {insp.technicianId === null ? (
                      <span>Unassigned</span>
                    ) : currentUserId && insp.technicianId === currentUserId ? (
                      <span>Assigned to you</span>
                    ) : null}
                    {insp.technicianName && (
                      <span>Tech: {insp.technicianName}</span>
                    )}
                    <span className="flex items-center gap-1">
                      <Droplets size={12} />
                      {insp.moistureReadings.length} readings
                    </span>
                    <span className="flex items-center gap-1">
                      <AlertTriangle size={12} />
                      {insp.affectedAreas.length} areas
                    </span>
                    <span className="flex items-center gap-1">
                      <Camera size={12} />
                      {insp.photos?.length || 0} photos
                    </span>
                    {(() => {
                      const env = latestEnvironmentalReading(
                        insp.environmentalData,
                      );
                      if (!env) return null;
                      return (
                        <span className="flex items-center gap-1">
                          <Thermometer size={12} />
                          {formatEnvironmentalValue(
                            env.ambientTemperature,
                            "°C",
                          )}{" "}
                          / {formatEnvironmentalValue(env.humidityLevel, "%")}
                        </span>
                      );
                    })()}
                  </div>
                </div>
                <div
                  className="flex items-center gap-1 flex-shrink-0"
                  onClick={(e) => e.stopPropagation()}
                >
                  {/* Next-step actions by status */}
                  {(insp.status === "CLASSIFIED" ||
                    insp.status === "SCOPED") && (
                    <button
                      type="button"
                      onClick={(e) => {
                        e.stopPropagation();
                        router.push(
                          `/dashboard/reports/new?inspectionId=${insp.id}`,
                        );
                      }}
                      className="flex whitespace-nowrap items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-medium bg-brand-harbour-50 dark:bg-brand-harbour-900/30 text-brand-harbour-700 dark:text-brand-harbour-300 hover:bg-brand-harbour-100 dark:hover:bg-brand-harbour-900/50 transition-colors"
                      title={`Generate report from ${insp.inspectionNumber}`}
                    >
                      <FileText size={14} />
                      Generate report
                    </button>
                  )}
                  {insp.status === "DRAFT" && (
                    <span className="hidden sm:inline-flex items-center gap-1 px-2 py-1 rounded text-xs text-slate-500 dark:text-slate-400 border border-slate-200 dark:border-slate-700">
                      Complete &amp; submit to classify
                    </span>
                  )}
                  {insp.status === "SUBMITTED" && (
                    <span className="hidden sm:inline-flex items-center gap-1 px-2 py-1 rounded text-xs text-amber-700 dark:text-amber-400 border border-amber-200 dark:border-amber-800/40">
                      Awaiting classification
                    </span>
                  )}
                  <button
                    type="button"
                    onClick={(e) => handleDeleteOne(e, insp.id)}
                    disabled={deleting}
                    className="p-2 rounded-lg text-neutral-600 dark:text-neutral-400 hover:text-destructive-subtle-foreground hover:bg-destructive-subtle dark:hover:bg-red-900/20 transition-colors disabled:opacity-50"
                    title="Delete inspection"
                  >
                    <Trash2 size={18} />
                  </button>
                  <ChevronRight
                    size={20}
                    className="text-neutral-700 dark:text-slate-600 group-hover:text-brand-harbour-500 transition-colors mt-1"
                  />
                </div>
              </div>
            );
          })}
        </div>
      )}

      {(serverFiltered || dateFiltered || cursor) && !loading && !listError && (
        <div className="flex items-center justify-center gap-4">
          {(serverFiltered || dateFiltered) && (
            <span role="status" className="text-sm text-neutral-600 dark:text-neutral-400">
              Showing {filtered.length} matching {filtered.length === 1 ? "job" : "jobs"}
            </span>
          )}
          {dateScanCapped && (
            <span className="text-sm text-neutral-600 dark:text-neutral-400">
              Checked the newest {inspections.length} jobs. Load more to check
              older ones.
            </span>
          )}
          {cursor && (
            <button
              type="button"
              onClick={loadMore}
              disabled={loadingMore}
              className="inline-flex items-center gap-2 px-3 py-2 rounded-lg text-sm font-medium bg-neutral-100 dark:bg-slate-800 text-neutral-700 dark:text-slate-300 hover:bg-neutral-200 dark:hover:bg-slate-700 disabled:opacity-50 transition-colors"
            >
              {loadingMore ? "Loading..." : "Load more"}
            </button>
          )}
        </div>
      )}

      {/* Delete Confirmation Dialog */}
      <DeleteConfirmationDialog
        open={deleteDialogOpen}
        onOpenChange={setDeleteDialogOpen}
        onConfirm={performDelete}
        title={
          deleteTarget?.type === "bulk"
            ? "Delete Multiple Inspections"
            : "Delete Inspection"
        }
        description={
          deleteTarget?.type === "bulk"
            ? "Are you sure you want to delete the selected inspections? This will permanently remove all selected inspections and their associated data."
            : "Are you sure you want to delete this inspection? This will permanently remove the inspection and all its associated data."
        }
        itemCount={
          deleteTarget?.type === "bulk" ? deleteTarget.ids?.length : undefined
        }
        isLoading={deleting}
      />
    </SimpleDashboardPageFrame>
  );
}
