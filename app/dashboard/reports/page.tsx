"use client";

import { useState, useMemo, useEffect } from "react";
import { useFetch } from "@/lib/hooks/useFetch";
import { useMobilePullRefreshHandler } from "@/components/mobile/MobilePullToRefresh";
import { DashboardListErrorBanner } from "@/components/dashboard/DashboardListErrorBanner";
import type { ParsedApiError } from "@/lib/client/parse-api-error";
import { DeleteConfirmationDialog } from "@/components/DeleteConfirmationDialog";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { isCapacitorIOS } from "@/lib/capacitor";
import {
  Search,
  Filter,
  Download,
  Eye,
  Edit,
  Copy,
  Trash2,
  CheckSquare,
  Square,
  GitBranch,
  RefreshCw,
  Sparkles,
  FileText,
} from "lucide-react";
import { DashboardListPageHeader } from "@/app/dashboard/components/DashboardListPageHeader";
import { SimpleDashboardPageFrame } from "@/app/dashboard/components/SimpleDashboardPageFrame";
import { workspaceHubLinks } from "@/lib/dashboard/workspace-secondary-links";
import toast from "react-hot-toast";
import {
  EvaluatorScoreBadge,
} from "@/components/SessionMetadataCard";
import { Button } from "@/components/ui/button";
import { StatusBadge, type StatusTone } from "@/components/StatusBadge";
import AiOwnershipBadge from "@/components/AiOwnershipBadge";
import { EmptyState } from "@/components/EmptyState";
import { Skeleton } from "@/components/ui/skeleton";
import { formatDate } from "@/lib/formatters";
import type { ReportWithSessionData } from "@/lib/session-types";
import { DataSourceSwitcher } from "@/components/dashboard/DataSourceSwitcher";
import { SyncedJobsPanel } from "@/components/dashboard/SyncedJobsPanel";
import {
  DASHBOARD_LIST_PAGE_SIZE,
  ListPagination,
} from "@/components/dashboard/ListPagination";
import type { DataSource } from "@/lib/synced-data/types";
import { apiErrorMessage } from "@/lib/api-error-message";
import { synopsisErrorMessage } from "@/lib/reports/synopsis-error-message";
import { claimWritersNotice } from "@/lib/claims/claim-profiles";
import {
  bulkZipResultMessage,
  readBulkZipSummary,
} from "@/lib/reports/bulk-zip-summary";

const REPORT_STATUS_TONES: Record<string, StatusTone> = {
  COMPLETED: "success",
  APPROVED: "success",
  PENDING: "warning",
  "In Progress": "info",
  DRAFT: "neutral",
  ARCHIVED: "neutral",
};

export default function ReportsPage() {
  const router = useRouter();
  const [filterOpen, setFilterOpen] = useState(false);
  const [searchTerm, setSearchTerm] = useState("");
  const [currentPage, setCurrentPage] = useState(1);
  const [dataSource, setDataSource] = useState<DataSource>("native");
  const {
    data: reportsData,
    loading,
    error: fetchError,
    refetch: refetchReports,
    refresh: refreshReports,
  } = useFetch<{ reports: ReportWithSessionData[] }>(
    dataSource === "native" ? "/api/reports" : null,
  );
  const listError: ParsedApiError | null = fetchError
    ? { code: "UNKNOWN", message: fetchError, status: 0 }
    : null;
  useMobilePullRefreshHandler(async () => {
    if (dataSource !== "native") return { kind: "cancelled", message: "Use the synced jobs panel to refresh this source." };
    return await refreshReports()
      ? { kind: "updated", message: "Reports updated" }
      : { kind: "error", message: "Could not refresh reports. Try again." };
  });
  const reports = useMemo(() => reportsData?.reports ?? [], [reportsData]);
  const [duplicating, setDuplicating] = useState<string | null>(null);
  const [_downloading, setDownloading] = useState<string | null>(null);
  // RA-1192: per-row synopsis generation. Keyed by report id so multiple rows
  // can be generated in parallel without stepping on each other's state.
  const [synopsising, setSynopsising] = useState<string | null>(null);
  const [localSynopsis, setLocalSynopsis] = useState<Record<string, string>>(
    {},
  );
  const [batchDownloading, setBatchDownloading] = useState(false);
  const [selectedReports, setSelectedReports] = useState<string[]>([]);
  const [showBulkDeleteModal, setShowBulkDeleteModal] = useState(false);
  const [filters, setFilters] = useState({
    status: "all",
    hazard: "all",
    insurance: "all",
    dateFrom: "",
    dateTo: "",
  });

  const itemsPerPage = DASHBOARD_LIST_PAGE_SIZE;

  // Duplicate report function
  const duplicateReport = async (reportId: string) => {
    try {
      setDuplicating(reportId);
      const response = await fetch(`/api/reports/${reportId}/duplicate`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
        },
      });

      if (response.ok) {
        const _newReport = await response.json();
        toast.success("Report duplicated successfully!", {
          duration: 4000,
          style: {
            background: "#1e293b",
            color: "#10b981",
            border: "1px solid #059669",
          },
        });
        refetchReports();
      } else {
        const errorData = await response.json();

        // Handle credit-related errors
        if (response.status === 402 && errorData.upgradeRequired) {
          toast.error(
            `Insufficient credits! You have ${errorData.creditsRemaining} credits remaining. Please upgrade your plan to create more reports.`,
            {
              duration: 6000,
              style: {
                background: "#1e293b",
                color: "#f87171",
                border: "1px solid #dc2626",
              },
            },
          );
          // RA-1842: iOS billing on web — skip auto-redirect on iOS Capacitor.
          if (!isCapacitorIOS()) {
            setTimeout(() => {
              router.push("/dashboard/pricing");
            }, 2000);
          }
          return;
        }

        // Handle other errors
        toast.error(
          errorData.error || "Failed to duplicate report. Please try again.",
        );
      }
    } catch (error) {
      console.error("Error duplicating report:", error);
      toast.error("Failed to duplicate report. Please try again.");
    } finally {
      setDuplicating(null);
    }
  };

  // RA-1192: Generate AI one-line synopsis for a row. Cached for 24h server-side.
  // RA-8899 PR2: the synopsis writer refuses a claim type with no AI writers.
  const canGenerateSynopsis = (report: ReportWithSessionData) =>
    !(localSynopsis[report.id] || report.aiSynopsis) &&
    !claimWritersNotice(report.hazardType);

  const generateSynopsis = async (reportId: string) => {
    try {
      setSynopsising(reportId);
      const response = await fetch(`/api/reports/${reportId}/synopsis`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
      });
      const payload = await response.json().catch(() => ({}));
      if (!response.ok) {
        if (response.status === 402 && payload.upgradeRequired) {
          toast.error(
            payload.error || "Active subscription required for AI summaries.",
          );
          if (!isCapacitorIOS()) {
            setTimeout(() => router.push("/dashboard/pricing"), 1500);
          }
          return;
        }
        if (response.status === 400) {
          toast.error(
            payload.error ||
              "Connect an AI integration first in Settings → Integrations.",
          );
          return;
        }
        if (response.status === 429) {
          toast.error("Too many requests. Try again in a minute.");
          return;
        }
        toast.error(synopsisErrorMessage(payload));
        return;
      }
      const synopsis = payload?.data?.aiSynopsis as string | undefined;
      if (synopsis) {
        setLocalSynopsis((prev) => ({ ...prev, [reportId]: synopsis }));
        toast.success(
          payload.data.cached
            ? "Loaded cached summary."
            : "AI summary generated.",
        );
      }
    } catch (error) {
      console.error("Error generating synopsis:", error);
      toast.error("Failed to generate AI summary.");
    } finally {
      setSynopsising(null);
    }
  };

  // Download report function
  const _downloadReport = async (reportId: string) => {
    try {
      setDownloading(reportId);
      const response = await fetch(`/api/reports/${reportId}/download`);

      if (response.ok) {
        const blob = await response.blob();
        const url = window.URL.createObjectURL(blob);
        const a = document.createElement("a");
        a.href = url;
        a.download = `water-damage-report-${reportId}.pdf`;
        document.body.appendChild(a);
        a.click();
        window.URL.revokeObjectURL(url);
        document.body.removeChild(a);
      } else {
        // STORM #5 — was a silent console-only failure; surface it so the
        // user knows the download didn't happen and can retry.
        console.error("Failed to download report");
        toast.error("Couldn't download the report. Please try again.");
      }
    } catch (error) {
      console.error("Error downloading report:", error);
      toast.error(
        "Couldn't download the report. Check your connection and try again.",
      );
    } finally {
      setDownloading(null);
    }
  };

  // RA-916: Batch download selected reports as ZIP
  const handleBatchDownload = async () => {
    if (selectedReports.length === 0) {
      toast.error("Select at least one report to download.");
      return;
    }
    if (selectedReports.length > 25) {
      toast.error(
        "Maximum 25 reports per batch download. Please narrow your selection.",
      );
      return;
    }

    const loadingToast = toast.loading(
      `Preparing ${selectedReports.length} PDF${selectedReports.length > 1 ? "s" : ""}…`,
    );
    setBatchDownloading(true);

    try {
      const response = await fetch("/api/reports/bulk-export-zip", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ ids: selectedReports }),
      });

      if (!response.ok) {
        const err = await response.json().catch(() => ({}));
        throw new Error(apiErrorMessage(err) || `Server error ${response.status}`);
      }

      const blob = await response.blob();
      const url = window.URL.createObjectURL(blob);
      const a = document.createElement("a");
      a.href = url;
      // Use the filename from the Content-Disposition header if present
      const disposition = response.headers.get("Content-Disposition");
      const match = disposition?.match(/filename="([^"]+)"/);
      a.download =
        match?.[1] ??
        `RestoreAssist_PDFs_${new Date().toISOString().slice(0, 10)}.zip`;
      document.body.appendChild(a);
      a.click();
      window.URL.revokeObjectURL(url);
      document.body.removeChild(a);

      // RA-8773: count what the server put in the ZIP, not what was ticked.
      const result = bulkZipResultMessage(readBulkZipSummary(response.headers));
      toast.dismiss(loadingToast);
      if (result.complete) {
        toast.success(result.message);
      } else {
        toast.error(result.message, { duration: 10000 });
      }
    } catch (error) {
      toast.dismiss(loadingToast);
      toast.error(
        error instanceof Error
          ? error.message
          : "Batch download failed. Please try again.",
      );
    } finally {
      setBatchDownloading(false);
    }
  };

  // Bulk delete functions
  const handleBulkDelete = async () => {
    if (selectedReports.length === 0) return;

    try {
      const response = await fetch("/api/reports/bulk-delete", {
        method: "DELETE",
        headers: {
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ ids: selectedReports }),
      });

      if (response.ok) {
        setSelectedReports([]);
        setShowBulkDeleteModal(false);
        refetchReports();
        toast.success(
          `Deleted ${selectedReports.length} report${selectedReports.length > 1 ? "s" : ""}.`,
        );
      } else {
        const body = await response.json().catch(() => ({}));
        toast.error(
          typeof body.error === "string"
            ? body.error
            : "Failed to delete reports. Please try again.",
        );
      }
    } catch (error) {
      console.error("Error deleting reports:", error);
      toast.error("Failed to delete reports. Please try again.");
    }
  };

  const toggleReportSelection = (reportId: string) => {
    setSelectedReports((prev) =>
      prev.includes(reportId)
        ? prev.filter((id) => id !== reportId)
        : [...prev, reportId],
    );
  };

  const selectAllReports = () => {
    setSelectedReports(paginatedReports.map((r) => r.id));
  };

  const clearSelection = () => {
    setSelectedReports([]);
  };

  // Data fetching handled by useFetch above — auto-fetches on mount + abort on unmount

  const filteredReports = useMemo(() => {
    return reports.filter((report) => {
      const matchesSearch =
        report.reportNumber?.toLowerCase().includes(searchTerm.toLowerCase()) ||
        report.clientName?.toLowerCase().includes(searchTerm.toLowerCase()) ||
        report.propertyAddress
          ?.toLowerCase()
          .includes(searchTerm.toLowerCase());

      const matchesStatus =
        filters.status === "all" || report.status === filters.status;
      const matchesHazard =
        filters.hazard === "all" || report.waterCategory === filters.hazard;
      const matchesInsurance =
        filters.insurance === "all" || report.policyType === filters.insurance;

      return (
        matchesSearch && matchesStatus && matchesHazard && matchesInsurance
      );
    });
  }, [reports, searchTerm, filters]);

  const paginatedReports = filteredReports.slice(
    (currentPage - 1) * itemsPerPage,
    currentPage * itemsPerPage,
  );

  // Keep page in range when filters shrink the list.
  useEffect(() => {
    const maxPage = Math.max(
      1,
      Math.ceil(filteredReports.length / itemsPerPage),
    );
    if (currentPage > maxPage) setCurrentPage(maxPage);
  }, [filteredReports.length, currentPage, itemsPerPage]);

  const formatCost = (cost: number | string | null | undefined) => {
    if (cost == null || cost === "") return "N/A";
    return typeof cost === "number" ? `$${cost.toLocaleString()}` : cost;
  };

  return (
    <SimpleDashboardPageFrame className="space-y-6 pb-10 pt-2">
      <DashboardListPageHeader
        className="mb-4"
        eyebrow="Simple workspace"
        title="My Reports"
        description="Manage and view all restoration reports"
        icon={<FileText className="h-7 w-7 text-brand-harbour-500" aria-hidden />}
        secondaryLinks={workspaceHubLinks({
          omitHref: "/dashboard/reports",
        })}
        primaryAction={
        <div className="flex items-center gap-3 flex-wrap justify-end w-full sm:w-auto">
          <DataSourceSwitcher
            id="reports-data-source"
            value={dataSource}
            onChange={(next) => {
              setDataSource(next);
              setSelectedReports([]);
              setSearchTerm("");
              setCurrentPage(1);
              setFilterOpen(false);
            }}
          />
          {dataSource === "native" && selectedReports.length > 0 && (
            <div className="flex items-center gap-2">
              <span className="text-sm text-slate-700 dark:text-slate-300">
                {selectedReports.length} selected
              </span>
              <button
                onClick={() => setShowBulkDeleteModal(true)}
                className="flex items-center gap-2 px-4 py-2 bg-red-500/20 text-red-700 dark:text-red-400 border border-red-500/30 rounded-lg hover:bg-red-500/30 transition-colors"
              >
                <Trash2 size={16} />
                Delete Selected
              </button>
              <button
                onClick={clearSelection}
                className="px-4 py-2 border border-slate-600 rounded-lg hover:bg-slate-100 dark:hover:bg-slate-800 transition-colors"
              >
                Clear
              </button>
            </div>
          )}
          {dataSource === "native" && (
            <Link
              href="/dashboard/reports/new"
              className="px-6 py-2 bg-gradient-to-r from-blue-600 to-brand-harbour-600 rounded-lg font-medium hover:shadow-lg hover:shadow-blue-500/50 transition-all"
            >
              New Report
            </Link>
          )}
        </div>
        }
      />

      {dataSource !== "native" ? (
        <>
          <div className="flex gap-4 items-center mb-4">
            <div className="flex-1 relative">
              <Search
                className="absolute left-3 top-1/2 transform -translate-y-1/2 text-slate-500 dark:text-slate-400"
                size={18}
              />
              <input
                type="text"
                aria-label="Search synced jobs"
                placeholder="Search synced jobs by title, client, address..."
                value={searchTerm}
                onChange={(e) => {
                  setSearchTerm(e.target.value);
                  setCurrentPage(1);
                }}
                className="w-full pl-10 pr-4 py-2 bg-slate-100 dark:bg-slate-800 border border-slate-200 dark:border-slate-700 rounded-lg focus:outline-none focus:border-brand-harbour-500 focus:ring-1 focus:ring-brand-harbour-500/50 text-slate-900 dark:text-white placeholder-slate-500"
              />
            </div>
          </div>
          <SyncedJobsPanel source={dataSource} searchTerm={searchTerm} />
        </>
      ) : (
        <>
      {/* Filters & Search */}
      <div className="flex gap-4 items-center mb-4">
        <div className="flex-1 relative">
          <Search
            className="absolute left-3 top-1/2 transform -translate-y-1/2 text-slate-500 dark:text-slate-400"
            size={18}
          />
          <input
            type="text"
            aria-label="Search reports"
            placeholder="Search by ID, client, address..."
            value={searchTerm}
            onChange={(e) => {
              setSearchTerm(e.target.value);
              setCurrentPage(1);
            }}
            className="w-full pl-10 pr-4 py-2 bg-slate-100 dark:bg-slate-800 border border-slate-200 dark:border-slate-700 rounded-lg focus:outline-none focus:border-brand-harbour-500 focus:ring-1 focus:ring-brand-harbour-500/50 text-slate-900 dark:text-white placeholder-slate-500"
          />
        </div>
        <button
          onClick={() => setFilterOpen(!filterOpen)}
          className="p-2 border border-slate-200 dark:border-slate-700 rounded-lg hover:bg-slate-100 dark:hover:bg-slate-800 transition-colors"
          aria-label="Toggle filters"
        >
          <Filter size={20} />
        </button>
        <button
          onClick={handleBatchDownload}
          disabled={batchDownloading || selectedReports.length === 0}
          className="p-2 border border-slate-200 dark:border-slate-700 rounded-lg hover:bg-slate-100 dark:hover:bg-slate-800 transition-colors disabled:opacity-40 disabled:cursor-not-allowed"
          aria-label={
            selectedReports.length > 0
              ? `Download ${selectedReports.length} selected report(s) as ZIP`
              : "Download selected reports as ZIP"
          }
          title={
            selectedReports.length > 0
              ? `Download ${selectedReports.length} selected report(s) as ZIP`
              : "Select reports to download"
          }
        >
          {batchDownloading ? (
            <div className="animate-spin rounded-full h-5 w-5 border-b-2 border-brand-harbour-500" />
          ) : (
            <Download size={20} />
          )}
        </button>
      </div>

      {/* Filter Panel */}
      {filterOpen && (
        <div className="p-4 rounded-lg border border-slate-200/50 dark:border-slate-700/50 bg-slate-100/30 dark:bg-slate-800/30 space-y-4 animate-fade-in">
          <div className="grid md:grid-cols-5 gap-4">
            <div>
              <label className="block text-sm font-medium mb-2">Status</label>
              <select
                value={filters.status}
                onChange={(e) => {
                  setFilters({ ...filters, status: e.target.value });
                  setCurrentPage(1);
                }}
                className="w-full px-3 py-2 bg-slate-200/50 dark:bg-slate-700/50 border border-slate-600 rounded-lg focus:outline-none focus:border-brand-harbour-500"
              >
                <option value="all">All Status</option>
                <option value="COMPLETED">Completed</option>
                <option value="DRAFT">Draft</option>
                <option value="PENDING">Pending</option>
                <option value="APPROVED">Approved</option>
                <option value="ARCHIVED">Archived</option>
              </select>
            </div>
            <div>
              <label className="block text-sm font-medium mb-2">
                Water Category
              </label>
              <select
                value={filters.hazard}
                onChange={(e) => {
                  setFilters({ ...filters, hazard: e.target.value });
                  setCurrentPage(1);
                }}
                className="w-full px-3 py-2 bg-slate-200/50 dark:bg-slate-700/50 border border-slate-600 rounded-lg focus:outline-none focus:border-brand-harbour-500"
              >
                <option value="all">All Categories</option>
                <option value="Category 1">Category 1</option>
                <option value="Category 2">Category 2</option>
                <option value="Category 3">Category 3</option>
              </select>
            </div>
            <div>
              <label className="block text-sm font-medium mb-2">
                Insurance Type
              </label>
              <select
                value={filters.insurance}
                onChange={(e) => {
                  setFilters({ ...filters, insurance: e.target.value });
                  setCurrentPage(1);
                }}
                className="w-full px-3 py-2 bg-slate-200/50 dark:bg-slate-700/50 border border-slate-600 rounded-lg focus:outline-none focus:border-brand-harbour-500"
              >
                <option value="all">All Types</option>
                <option value="Building & Contents">Building & Contents</option>
                <option value="Standalone Building">Standalone Building</option>
                <option value="Standalone Contents">Standalone Contents</option>
                <option value="Landlord Insurance">Landlord Insurance</option>
                <option value="Portable Valuables">Portable Valuables</option>
              </select>
            </div>
            <div>
              <label htmlFor="reports-date-from" className="block text-sm font-medium mb-2">
                From Date
              </label>
              <input
                id="reports-date-from"
                type="date"
                value={filters.dateFrom}
                onChange={(e) =>
                  setFilters({ ...filters, dateFrom: e.target.value })
                }
                className="w-full px-3 py-2 bg-slate-200/50 dark:bg-slate-700/50 border border-slate-600 rounded-lg focus:outline-none focus:border-brand-harbour-500"
              />
            </div>
            <div>
              <label htmlFor="reports-date-to" className="block text-sm font-medium mb-2">To Date</label>
              <input
                id="reports-date-to"
                type="date"
                value={filters.dateTo}
                onChange={(e) =>
                  setFilters({ ...filters, dateTo: e.target.value })
                }
                className="w-full px-3 py-2 bg-slate-200/50 dark:bg-slate-700/50 border border-slate-600 rounded-lg focus:outline-none focus:border-brand-harbour-500"
              />
            </div>
          </div>
          <div className="flex gap-2">
            {/* RA-1190: "Apply Filters" button removed — filters auto-apply
                on change via onChange handlers above. The button was a dead
                no-op that misled users into thinking they had to click it. */}
            <button
              onClick={() => {
                setFilters({
                  status: "all",
                  hazard: "all",
                  insurance: "all",
                  dateFrom: "",
                  dateTo: "",
                });
                setCurrentPage(1);
              }}
              className="px-4 py-2 border border-slate-600 rounded-lg text-sm hover:bg-slate-100 dark:hover:bg-slate-800"
            >
              Clear All
            </button>
          </div>
        </div>
      )}

      {/* Fetch error */}
      {listError && !loading && (
        <DashboardListErrorBanner
          resourceLabel="reports"
          error={listError}
          onRetry={refetchReports}
        />
      )}

      {/* Reports Table */}
      {!listError && (
      <>
      <div className="rounded-lg border border-slate-200/50 dark:border-slate-700/50 bg-slate-100/30 dark:bg-slate-800/30 overflow-hidden mb-4">
        {loading ? (
          <div className="divide-y divide-slate-200/50 dark:divide-slate-700/50">
            {Array.from({ length: 6 }).map((_, i) => (
              <div key={i} className="flex items-center gap-4 px-4 py-3">
                <Skeleton className="h-4 w-4 rounded" />
                <Skeleton className="h-4 w-32" />
                <Skeleton className="h-4 w-48 flex-1" />
                <Skeleton className="h-5 w-20 rounded-full" />
                <Skeleton className="h-4 w-24" />
                <Skeleton className="h-4 w-16" />
              </div>
            ))}
          </div>
        ) : (
          <>
            {/* RA-1217 — mobile card layout below sm breakpoint.
                Matches the data in the table below but stacks for phones so
                field techs aren't horizontally-scrolling through 11 columns. */}
            <div className="sm:hidden space-y-3 px-4 py-4">
              {paginatedReports.length === 0 ? (
                <div className="text-center py-8 text-slate-700 dark:text-slate-300">
                  No reports found.{" "}
                  <Link
                    href="/dashboard/reports/new"
                    className="text-brand-harbour-700 dark:text-brand-harbour-400 hover:underline"
                  >
                    Create your first report
                  </Link>
                </div>
              ) : (
                paginatedReports.map((report, i) => (
                  <div
                    key={report.id || i}
                    className="rounded-xl border border-slate-200/50 dark:border-slate-700/50 bg-white/50 dark:bg-slate-900/50 p-4"
                  >
                    <div className="flex items-start gap-3">
                      <button
                        onClick={() => toggleReportSelection(report.id)}
                        aria-label={
                          selectedReports.includes(report.id)
                            ? "Deselect report"
                            : "Select report"
                        }
                        className="mt-1 flex-shrink-0 text-slate-500 dark:text-slate-400 hover:text-slate-900 dark:hover:text-white transition-colors min-h-[24px] min-w-[24px]"
                      >
                        {selectedReports.includes(report.id) ? (
                          <CheckSquare size={20} className="text-brand-harbour-700 dark:text-brand-harbour-400" />
                        ) : (
                          <Square size={20} />
                        )}
                      </button>
                      <div className="flex-1 min-w-0">
                        <div className="flex items-center gap-2 flex-wrap mb-2">
                          <Link
                            href={`/dashboard/reports/${report.id}`}
                            className="font-mono text-sm font-semibold text-brand-harbour-700 dark:text-brand-harbour-400 hover:underline"
                          >
                            {report.reportNumber || report.id}
                          </Link>
                          <StatusBadge
                            tone={
                              REPORT_STATUS_TONES[report.status ?? ""] ??
                              "neutral"
                            }
                          >
                            {report.status || "COMPLETED"}
                          </StatusBadge>
                          <AiOwnershipBadge report={report} />
                          <span className="px-2 py-0.5 rounded-full text-xs font-medium bg-slate-200/50 dark:bg-slate-700/50 text-slate-700 dark:text-slate-300 flex items-center gap-1">
                            {report.waterCategory || "—"}
                          </span>
                        </div>
                        <div className="text-sm text-slate-900 dark:text-white font-medium truncate">
                          {report.clientName || "N/A"}
                        </div>
                        {/* RA-1192: AI one-liner (mobile). Shown only when present. */}
                        {(localSynopsis[report.id] || report.aiSynopsis) && (
                          <p className="text-xs text-slate-500 dark:text-slate-400 italic mt-0.5 mb-1 line-clamp-2">
                            {localSynopsis[report.id] || report.aiSynopsis}
                          </p>
                        )}
                        <div className="text-xs text-slate-700 dark:text-slate-300 truncate mb-2">
                          {report.propertyAddress || "No address"}
                        </div>
                        <div className="flex items-center gap-4 text-xs text-slate-500 dark:text-slate-400 flex-wrap">
                          <span className="font-medium text-slate-700 dark:text-slate-300">
                            {formatCost(report.estimatedCost)}
                          </span>
                          <span>{formatDate(report.createdAt)}</span>
                          {report.policyType && (
                            <span>{report.policyType}</span>
                          )}
                        </div>
                        <div className="flex items-center gap-2 mt-3">
                          <Link
                            href={`/dashboard/reports/${report.id}`}
                            className="inline-flex items-center justify-center min-h-[44px] min-w-[44px] px-3 rounded-lg border border-slate-200 dark:border-slate-700 hover:bg-slate-200/50 dark:hover:bg-slate-700/50 transition-colors text-xs"
                            aria-label="View report"
                          >
                            <Eye size={16} />
                          </Link>
                          <Link
                            href={`/dashboard/reports/${report.id}/edit`}
                            className="inline-flex items-center justify-center min-h-[44px] min-w-[44px] px-3 rounded-lg border border-slate-200 dark:border-slate-700 hover:bg-slate-200/50 dark:hover:bg-slate-700/50 transition-colors text-xs"
                            aria-label="Edit report"
                          >
                            <Edit size={16} />
                          </Link>
                          <button
                            onClick={() => duplicateReport(report.id)}
                            disabled={duplicating === report.id}
                            className="inline-flex items-center justify-center min-h-[44px] min-w-[44px] px-3 rounded-lg border border-slate-200 dark:border-slate-700 hover:bg-slate-200/50 dark:hover:bg-slate-700/50 transition-colors text-xs disabled:opacity-50"
                            aria-label="Duplicate report"
                          >
                            {duplicating === report.id ? (
                              <div className="animate-spin rounded-full h-4 w-4 border-b-2 border-brand-harbour-500" />
                            ) : (
                              <Copy size={16} />
                            )}
                          </button>
                          {/* RA-1192: generate AI summary (mobile). Hidden once populated,
                              and for a claim type with no AI writers (RA-8899). */}
                          {canGenerateSynopsis(report) && (
                            <button
                              onClick={() => generateSynopsis(report.id)}
                              disabled={synopsising === report.id}
                              className="inline-flex items-center justify-center min-h-[44px] min-w-[44px] px-3 rounded-lg border border-slate-200 dark:border-slate-700 hover:bg-slate-200/50 dark:hover:bg-slate-700/50 transition-colors text-xs disabled:opacity-50"
                              aria-label="Generate AI summary"
                            >
                              {synopsising === report.id ? (
                                <div className="animate-spin rounded-full h-4 w-4 border-b-2 border-brand-harbour-500" />
                              ) : (
                                <Sparkles size={16} className="text-brand-harbour-700 dark:text-brand-harbour-400" />
                              )}
                            </button>
                          )}
                        </div>
                      </div>
                    </div>
                  </div>
                ))
              )}
            </div>

            {/* Desktop/tablet table — hidden on phone. Keeps the existing
                11-column experience for sm+ screens unchanged. */}
            <div className="hidden sm:block overflow-x-auto">
              <table className="w-full text-sm">
                {/* RA-1189 — sticky header so column labels persist when
                    scrolling a long report list. backdrop-blur avoids a
                    hard visual break when rows scroll behind it. */}
                <thead className="sticky top-0 z-10 backdrop-blur-sm bg-white/80 dark:bg-slate-900/80">
                  <tr className="border-b border-slate-200 dark:border-slate-700">
                    <th className="text-left py-4 px-6 text-slate-700 dark:text-slate-300 font-medium">
                      <button
                        onClick={
                          selectedReports.length === paginatedReports.length
                            ? clearSelection
                            : selectAllReports
                        }
                        className="flex items-center gap-2 hover:text-slate-900 dark:hover:text-white transition-colors"
                      >
                        {selectedReports.length === paginatedReports.length ? (
                          <CheckSquare size={16} />
                        ) : (
                          <Square size={16} />
                        )}
                        Select All
                      </button>
                    </th>
                    <th className="text-left py-4 px-6 text-slate-700 dark:text-slate-300 font-medium">
                      Report ID
                    </th>
                    <th className="text-left py-4 px-6 text-slate-700 dark:text-slate-300 font-medium">
                      Client
                    </th>
                    <th className="text-left py-4 px-6 text-slate-700 dark:text-slate-300 font-medium">
                      Property
                    </th>
                    <th className="text-left py-4 px-6 text-slate-700 dark:text-slate-300 font-medium">
                      Category
                    </th>
                    <th className="text-left py-4 px-6 text-slate-700 dark:text-slate-300 font-medium">
                      Insurance
                    </th>
                    <th className="text-left py-4 px-6 text-slate-700 dark:text-slate-300 font-medium">
                      Status
                    </th>
                    <th className="text-left py-4 px-6 text-slate-700 dark:text-slate-300 font-medium">
                      Cost
                    </th>
                    <th className="text-left py-4 px-6 text-slate-700 dark:text-slate-300 font-medium">
                      Session
                    </th>
                    <th className="text-left py-4 px-6 text-slate-700 dark:text-slate-300 font-medium">
                      Date
                    </th>
                    <th className="text-left py-4 px-6 text-slate-700 dark:text-slate-300 font-medium">
                      Actions
                    </th>
                  </tr>
                </thead>
                <tbody>
                  {paginatedReports.length === 0 ? (
                    // RA-1193 — proper empty state panel matching
                    // dashboard/inspections pattern: icon + headline +
                    // primary CTA, not a single line in a table cell.
                    <tr>
                      <td colSpan={11} className="py-16 px-6">
                        <EmptyState
                          icon={<GitBranch size={40} aria-hidden />}
                          title="No reports yet"
                          description="Water-damage reports appear here once you complete an inspection. Start one to generate your first IICRC-aligned report."
                          primaryAction={{
                            label: "Create your first report",
                            href: "/dashboard/reports/new",
                          }}
                        />
                      </td>
                    </tr>
                  ) : (
                    paginatedReports.map((report, i) => (
                      <tr
                        key={report.id || i}
                        className="border-b border-slate-200/50 dark:border-slate-700/50 hover:bg-slate-200/30 dark:hover:bg-slate-700/30 transition-colors"
                      >
                        <td className="py-4 px-6">
                          <button
                            onClick={() => toggleReportSelection(report.id)}
                            className="flex items-center gap-2 hover:text-slate-900 dark:hover:text-white transition-colors"
                            aria-label={
                              selectedReports.includes(report.id)
                                ? "Deselect report"
                                : "Select report"
                            }
                            aria-pressed={selectedReports.includes(report.id)}
                          >
                            {selectedReports.includes(report.id) ? (
                              <CheckSquare
                                size={16}
                                className="text-brand-harbour-700 dark:text-brand-harbour-400"
                              />
                            ) : (
                              <Square size={16} />
                            )}
                          </button>
                        </td>
                        <td className="py-4 px-6 font-medium text-brand-harbour-700 dark:text-brand-harbour-400">
                          <Link
                            href={`/dashboard/reports/${report.id}`}
                            className="hover:underline"
                          >
                            {report.reportNumber || report.id}
                          </Link>
                        </td>
                        <td className="py-4 px-6 max-w-[260px]">
                          <div className="font-medium">
                            {report.clientName || "N/A"}
                          </div>
                          {/* RA-1192: AI one-liner beneath the client name. */}
                          {(localSynopsis[report.id] || report.aiSynopsis) && (
                            <p className="text-xs text-slate-500 dark:text-slate-400 italic mt-0.5 line-clamp-2">
                              {localSynopsis[report.id] || report.aiSynopsis}
                            </p>
                          )}
                          {canGenerateSynopsis(report) && (
                            <Button
                              type="button"
                              variant="ghost"
                              size="sm"
                              disabled={synopsising === report.id}
                              onClick={() => generateSynopsis(report.id)}
                              className="mt-1 h-6 px-2 text-xs text-brand-harbour-700 dark:text-brand-harbour-400 hover:text-brand-harbour-700 dark:hover:text-brand-harbour-300 hover:bg-slate-200/40 dark:hover:bg-slate-700/40"
                            >
                              {synopsising === report.id ? (
                                <div className="animate-spin rounded-full h-3 w-3 border-b-2 border-brand-harbour-500" />
                              ) : (
                                <Sparkles size={12} />
                              )}
                              {synopsising === report.id
                                ? "Generating…"
                                : "Generate AI summary"}
                            </Button>
                          )}
                        </td>
                        <td className="py-4 px-6 text-slate-700 dark:text-slate-300 text-xs">
                          {report.propertyAddress || "N/A"}
                        </td>
                        <td className="py-4 px-6">
                          <span className="flex items-center gap-2">
                            {report.waterCategory || "N/A"}
                          </span>
                        </td>
                        <td className="py-4 px-6 text-xs">
                          {report.policyType || "N/A"}
                        </td>
                        <td className="py-4 px-6">
                          <div className="flex flex-col items-start gap-1.5">
                            <StatusBadge
                              tone={
                                REPORT_STATUS_TONES[report.status ?? ""] ??
                                "neutral"
                              }
                            >
                              {report.status || "COMPLETED"}
                            </StatusBadge>
                            <AiOwnershipBadge report={report} />
                          </div>
                        </td>
                        <td className="py-4 px-6 font-medium">
                          {formatCost(report.estimatedCost)}
                        </td>
                        <td className="py-4 px-6">
                          <div className="flex flex-col gap-1 min-w-[130px]">
                            {/* Phase progress mini-bar */}
                            {report.phases && report.phases.length > 0 && (
                              <div className="flex items-center gap-1">
                                <div className="flex gap-0.5 flex-1">
                                  {report.phases.map((p) => (
                                    <div
                                      key={p.phase}
                                      title={p.label}
                                      className={`flex-1 h-1.5 rounded-sm ${
                                        p.completed
                                          ? "bg-brand-harbour-500"
                                          : "bg-slate-200 dark:bg-slate-700"
                                      }`}
                                    />
                                  ))}
                                </div>
                                <span className="text-xs text-slate-700 dark:text-slate-300 flex-shrink-0">
                                  {
                                    report.phases.filter((p) => p.completed)
                                      .length
                                  }
                                  /{report.phases.length}
                                </span>
                              </div>
                            )}
                            {/* Evaluator score badge */}
                            {report.evaluatorScores != null && (
                              <EvaluatorScoreBadge
                                scores={report.evaluatorScores}
                              />
                            )}
                            {/* Fan-out count + retry count */}
                            <div className="flex items-center gap-1.5 flex-wrap">
                              {(report.fanOutSessions?.length ?? 0) > 0 && (
                                <span className="flex items-center gap-0.5 text-xs text-slate-700 dark:text-slate-300">
                                  <GitBranch size={10} />
                                  {report.fanOutSessions!.length}
                                </span>
                              )}
                              {(report.evaluatorScores?.retryCount ?? 0) >
                                0 && (
                                <span className="flex items-center gap-0.5 text-xs text-orange-700 dark:text-orange-400">
                                  <RefreshCw size={10} />
                                  {report.evaluatorScores!.retryCount}
                                </span>
                              )}
                            </div>
                          </div>
                        </td>
                        <td className="py-4 px-6 text-slate-700 dark:text-slate-300">
                          {formatDate(report.createdAt)}
                        </td>
                        <td className="py-4 px-6">
                          <div className="flex items-center gap-2">
                            <Link
                              href={`/dashboard/reports/${report.id}`}
                              className="p-1 hover:bg-slate-200 dark:hover:bg-slate-700 rounded transition-colors"
                              title="View"
                              aria-label="View report"
                            >
                              <Eye size={16} />
                            </Link>
                            <Link
                              href={`/dashboard/reports/${report.id}/edit`}
                              className="p-1 hover:bg-slate-200 dark:hover:bg-slate-700 rounded transition-colors"
                              title="Edit"
                              aria-label="Edit report"
                            >
                              <Edit size={16} />
                            </Link>
                            <button
                              onClick={() => duplicateReport(report.id)}
                              disabled={duplicating === report.id}
                              className="p-1 hover:bg-slate-200 dark:hover:bg-slate-700 rounded transition-colors disabled:opacity-50"
                              title="Duplicate"
                              aria-label="Duplicate report"
                            >
                              {duplicating === report.id ? (
                                <div className="animate-spin rounded-full h-4 w-4 border-b-2 border-brand-harbour-500"></div>
                              ) : (
                                <Copy size={16} />
                              )}
                            </button>
                            {/* <button 
                            onClick={() => downloadReport(report.id)}
                            disabled={downloading === report.id}
                            className="p-1 hover:bg-slate-200 dark:hover:bg-slate-700 rounded transition-colors disabled:opacity-50"
                            title="Download PDF"
                          >
                            {downloading === report.id ? (
                              <div className="animate-spin rounded-full h-4 w-4 border-b-2 border-brand-harbour-500"></div>
                            ) : (
                              <Download size={16} />
                            )}
                          </button>
                          <button className="p-1 hover:bg-slate-200 dark:hover:bg-slate-700 rounded transition-colors" title="More">
                            <MoreVertical size={16} />
                          </button> */}
                          </div>
                        </td>
                      </tr>
                    ))
                  )}
                </tbody>
              </table>
            </div>
          </>
        )}
      </div>

      {/* Pagination */}
      <ListPagination
        page={currentPage}
        pageSize={itemsPerPage}
        total={filteredReports.length}
        onPageChange={setCurrentPage}
        noun="reports"
      />
      </>
      )}
        </>
      )}

      {/* RA-1191 — replaced custom bulk-delete modal with shared shadcn
          AlertDialog-based DeleteConfirmationDialog (focus trap, Esc,
          consistent with dashboard/inspections). */}
      <DeleteConfirmationDialog
        open={showBulkDeleteModal}
        onOpenChange={setShowBulkDeleteModal}
        onConfirm={handleBulkDelete}
        title="Delete selected reports?"
        description="This will permanently delete the selected reports and all associated data. This action cannot be undone."
        itemCount={selectedReports.length}
        itemName="report"
      />
    </SimpleDashboardPageFrame>
  );
}
