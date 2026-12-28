"use client";

import { useState, useEffect, useRef } from "react";
import { useSession } from "next-auth/react";
import { Download, Loader2, ChevronDown, Users } from "lucide-react";
import { cn } from "@/lib/utils";

export interface AnalyticsFiltersValue {
  dateRange: string;
  customFrom?: string;
  customTo?: string;
  hazardType?: string;
  status?: string;
  userId?: string; // For filtering by specific team member
}

interface AnalyticsFiltersProps {
  onFiltersChange: (filters: AnalyticsFiltersValue) => void;
  isLoading: boolean;
  /** Tells the reader itself when a file couldn't be made. */
  onExport?: (format: "csv" | "excel" | "pdf") => Promise<void>;
}

const hazardTypes = [
  { value: "", label: "All Hazard Types" },
  { value: "Water", label: "Water Damage" },
  { value: "Fire", label: "Fire Damage" },
  { value: "Mould", label: "Mould" },
  { value: "Storm", label: "Storm" },
  { value: "Other", label: "Other" },
];

const statuses = [
  { value: "", label: "All Statuses" },
  { value: "DRAFT", label: "Draft" },
  { value: "PENDING", label: "Pending" },
  { value: "APPROVED", label: "Approved" },
  { value: "COMPLETED", label: "Completed" },
  { value: "ARCHIVED", label: "Archived" },
];

/**
 * Both dates are there, and in order. A year still being typed reads as one
 * long ago (0002, 0020, 0202), so it isn't a date yet. The boxes say the same.
 */
const EARLIEST = "1900-01-01";
const isRange = (from: string, to: string) => from >= EARLIEST && to !== "" && from <= to;

type TeamMember = {
  id: string;
  name: string | null;
  email: string;
  role: "ADMIN" | "MANAGER" | "USER";
};

export default function AnalyticsFilters({
  onFiltersChange,
  isLoading,
  onExport,
}: AnalyticsFiltersProps) {
  const { data: session } = useSession();
  const [dateRange, setDateRange] = useState("30days");
  const [customFrom, setCustomFrom] = useState("");
  const [customTo, setCustomTo] = useState("");
  const [hazardType, setHazardType] = useState("");
  const [status, setStatus] = useState("");
  const [selectedUserId, setSelectedUserId] = useState("");
  const [teamMembers, setTeamMembers] = useState<TeamMember[]>([]);
  const [loadingMembers, setLoadingMembers] = useState(false);
  const [exportLoading, setExportLoading] = useState(false);
  const [showExportMenu, setShowExportMenu] = useState(false);
  // The period the page shows now. It stays while a custom range is incomplete.
  const shownPeriod = useRef<
    Pick<AnalyticsFiltersValue, "dateRange" | "customFrom" | "customTo">
  >({ dateRange: "30days" });

  const isAdmin = session?.user?.role === "ADMIN";
  const isManager = session?.user?.role === "MANAGER";
  const canFilterByTeamMember = isAdmin || isManager;

  // Fetch team members for Admin and Manager
  useEffect(() => {
    if (canFilterByTeamMember) {
      const fetchTeamMembers = async () => {
        setLoadingMembers(true);
        try {
          const res = await fetch("/api/team/members");
          if (res.ok) {
            const json = await res.json();
            let filtered = (json.members || []).filter(
              (m: TeamMember) => m.id !== session?.user?.id,
            );

            // Admin: Show Managers and Technicians
            // Manager: Show only Technicians (their direct reports)
            if (isManager) {
              filtered = filtered.filter((m: TeamMember) => m.role === "USER");
            } else if (isAdmin) {
              filtered = filtered.filter((m: TeamMember) => m.role !== "ADMIN");
            }

            setTeamMembers(filtered);
          }
        } catch (err) {
          console.error("Failed to load team members:", err);
        } finally {
          setLoadingMembers(false);
        }
      };
      fetchTeamMembers();
    }
  }, [canFilterByTeamMember, isAdmin, isManager, session?.user?.id]);

  const applyFilters = (changed: Partial<AnalyticsFiltersValue>) => {
    const next = {
      dateRange,
      customFrom,
      customTo,
      hazardType,
      status,
      userId: selectedUserId,
      ...changed,
    };
    const custom = next.dateRange === "custom";
    // A custom range counts once it has both dates, in order. Until then the
    // period stays as it was, and every other choice still applies.
    if (!custom || isRange(next.customFrom, next.customTo)) {
      shownPeriod.current = {
        dateRange: next.dateRange,
        customFrom: custom ? next.customFrom : undefined,
        customTo: custom ? next.customTo : undefined,
      };
    } else if (!("hazardType" in changed)) {
      return;
    }
    onFiltersChange({
      ...shownPeriod.current,
      hazardType: next.hazardType || undefined,
      status: next.status || undefined,
      userId: next.userId || undefined,
    });
  };

  const handleDateRangeChange = (newRange: string) => {
    setDateRange(newRange);
    applyFilters({ dateRange: newRange });
  };

  const handleFilterChange = (
    newHazard?: string,
    newStatus?: string,
    newUserId?: string,
  ) => {
    if (newHazard !== undefined) setHazardType(newHazard);
    if (newStatus !== undefined) setStatus(newStatus);
    if (newUserId !== undefined) setSelectedUserId(newUserId);
    applyFilters({
      hazardType: newHazard ?? hazardType,
      status: newStatus ?? status,
      userId: newUserId ?? selectedUserId,
    });
  };

  const handleExport = async (format: "csv" | "excel" | "pdf") => {
    if (!onExport) return;

    try {
      setExportLoading(true);
      await onExport(format);
      setShowExportMenu(false);
    } finally {
      setExportLoading(false);
    }
  };

  const controlClass = cn(
    "h-9 px-3 rounded-md text-sm focus:outline-none focus:ring-2 focus:ring-brand-harbour-500/40 disabled:opacity-50",
    "bg-background border border-neutral-200 dark:border-slate-700/60 text-foreground",
  );

  return (
    <div className="flex flex-col gap-3 sm:flex-row sm:flex-wrap sm:items-center sm:justify-between">
      <div className="flex flex-wrap items-center gap-3">
        <div className="flex items-center gap-2">
          <label className="text-xs font-medium text-muted-foreground whitespace-nowrap">
            Date range
          </label>
          <select
            value={dateRange}
            onChange={(e) => handleDateRangeChange(e.target.value)}
            disabled={isLoading}
            className={controlClass}
          >
            <option value="7days">Last 7 days</option>
            <option value="14days">Last 14 days</option>
            <option value="30days">Last 30 days</option>
            <option value="90days">Last 90 days</option>
            <option value="ytd">Year to date</option>
            <option value="custom">Custom range</option>
          </select>
        </div>

        {dateRange === "custom" && (
          <div className="flex items-center gap-2">
            <input
              type="date"
              value={customFrom}
              min={EARLIEST}
              max={customTo || undefined}
              aria-label="From"
              onChange={(e) => {
                setCustomFrom(e.target.value);
                applyFilters({ customFrom: e.target.value });
              }}
              className={controlClass}
            />
            <span className="text-muted-foreground text-xs">to</span>
            <input
              type="date"
              value={customTo}
              min={customFrom || EARLIEST}
              aria-label="To"
              onChange={(e) => {
                setCustomTo(e.target.value);
                applyFilters({ customTo: e.target.value });
              }}
              className={controlClass}
            />
            {!isRange(customFrom, customTo) && (
              <span className="text-xs text-muted-foreground" role="status">
                {!customFrom || !customTo
                  ? "Choose both dates to change the period"
                  : customFrom < EARLIEST
                    ? "Choose a first date from 1900 on"
                    : "Choose a last date on or after the first"}
              </span>
            )}
          </div>
        )}

        <div className="flex items-center gap-2">
          <label className="text-xs font-medium text-muted-foreground">
            Hazard
          </label>
          <select
            value={hazardType}
            onChange={(e) => handleFilterChange(e.target.value, undefined)}
            disabled={isLoading}
            className={controlClass}
          >
            {hazardTypes.map((h) => (
              <option key={h.value} value={h.value}>
                {h.label}
              </option>
            ))}
          </select>
        </div>

        <div className="flex items-center gap-2">
          <label className="text-xs font-medium text-muted-foreground">
            Status
          </label>
          <select
            value={status}
            onChange={(e) => handleFilterChange(undefined, e.target.value)}
            disabled={isLoading}
            className={controlClass}
          >
            {statuses.map((s) => (
              <option key={s.value} value={s.value}>
                {s.label}
              </option>
            ))}
          </select>
        </div>

        {canFilterByTeamMember && (
          <div className="flex items-center gap-2">
            <label className="text-xs font-medium text-muted-foreground flex items-center gap-1">
              <Users className="w-3.5 h-3.5" />
              {isManager ? "Technician" : "Team member"}
            </label>
            <select
              value={selectedUserId}
              onChange={(e) =>
                handleFilterChange(undefined, undefined, e.target.value)
              }
              disabled={isLoading || loadingMembers}
              className={cn(controlClass, "min-w-[180px]")}
            >
              <option value="">My own reports</option>
              {loadingMembers ? (
                <option value="" disabled>
                  Loading…
                </option>
              ) : teamMembers.length > 0 ? (
                teamMembers.map((member) => (
                  <option key={member.id} value={member.id}>
                    {member.name || member.email} (
                    {member.role === "MANAGER" ? "Manager" : "Technician"})
                  </option>
                ))
              ) : (
                <option value="" disabled>
                  No {isManager ? "technicians" : "team members"} available
                </option>
              )}
            </select>
          </div>
        )}

        {isLoading && (
          <div className="flex items-center gap-2 text-muted-foreground">
            <Loader2 size={14} className="animate-spin text-brand-harbour-500" />
            <span className="text-xs">Updating…</span>
          </div>
        )}
      </div>

      {onExport && (
      <div className="relative shrink-0">
        <button
          type="button"
          onClick={() => setShowExportMenu(!showExportMenu)}
          disabled={exportLoading || isLoading}
          className={cn(
            "inline-flex items-center gap-2 h-9 px-3 rounded-md text-sm font-medium transition-colors disabled:opacity-50",
            "border border-neutral-200 dark:border-slate-700/60 bg-background text-foreground hover:bg-muted",
          )}
        >
          {exportLoading ? (
            <Loader2 size={16} className="animate-spin" />
          ) : (
            <Download size={16} />
          )}
          Export
          <ChevronDown size={14} />
        </button>

        {showExportMenu && (
          <div className="absolute right-0 mt-2 w-48 rounded-md border border-neutral-200 dark:border-slate-700/60 bg-white dark:bg-slate-900/50 shadow-lg z-50 overflow-hidden">
            <button
              type="button"
              onClick={() => handleExport("csv")}
              disabled={exportLoading || isLoading}
              className="block w-full text-left px-4 py-2 text-sm text-foreground hover:bg-muted disabled:opacity-50"
            >
              Export as CSV
            </button>
            <button
              type="button"
              onClick={() => handleExport("excel")}
              disabled={exportLoading || isLoading}
              className="block w-full text-left px-4 py-2 text-sm text-foreground hover:bg-muted disabled:opacity-50"
            >
              Export as Excel
            </button>
            <button
              type="button"
              onClick={() => handleExport("pdf")}
              disabled={exportLoading || isLoading}
              className="block w-full text-left px-4 py-2 text-sm text-foreground hover:bg-muted disabled:opacity-50"
            >
              Export as PDF
            </button>
          </div>
        )}
      </div>
      )}
    </div>
  );
}
