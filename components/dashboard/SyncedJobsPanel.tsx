"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import Link from "next/link";
import toast from "react-hot-toast";
import {
  ChromeDownload,
  ChromeEye,
  ChromePlug,
  ChromeSpinner,
} from "@/components/brand/chrome-icons";
import { EmptyState } from "@/components/EmptyState";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { StatusBadge, type StatusTone } from "@/components/StatusBadge";
import {
  DASHBOARD_LIST_PAGE_SIZE,
  ListPagination,
} from "@/components/dashboard/ListPagination";
import type {
  ExternalDataSource,
  SyncedJobRow,
  SyncedListPagination,
  SyncedListResponse,
} from "@/lib/synced-data/types";
import { apiErrorMessage } from "@/lib/api-error-message";
import { readImportResult } from "@/lib/integrations/import-result";
import { LossTypeSelect } from "@/components/integrations/LossTypeSelect";

const STATUS_TONES: Record<string, StatusTone> = {
  COMPLETED: "success",
  PAID: "success",
  INVOICED: "success",
  ACTIVE: "info",
  IN_PROGRESS: "info",
  PENDING: "warning",
  DRAFT: "neutral",
  QUOTE: "neutral",
};

interface SyncedJobsPanelProps {
  source: ExternalDataSource;
  searchTerm: string;
}

export function SyncedJobsPanel({ source, searchTerm }: SyncedJobsPanelProps) {
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [connected, setConnected] = useState(true);
  const [message, setMessage] = useState<string | undefined>();
  const [items, setItems] = useState<SyncedJobRow[]>([]);
  const [page, setPage] = useState(1);
  const [pagination, setPagination] = useState<SyncedListPagination>({
    page: 1,
    pageSize: DASHBOARD_LIST_PAGE_SIZE,
    total: 0,
    totalPages: 0,
  });
  const [importing, setImporting] = useState<ReadonlySet<string>>(new Set());
  const [lossType, setLossType] = useState("");
  const [detail, setDetail] = useState<SyncedJobRow | null>(null);

  // When source/search change, always fetch page 1 (avoid racing page=N
  // from the previous list with the new filters).
  const listKey = `${source}|${searchTerm}`;
  const [activeListKey, setActiveListKey] = useState(listKey);
  const requestPage = listKey === activeListKey ? page : 1;

  useEffect(() => {
    if (listKey !== activeListKey) {
      setActiveListKey(listKey);
      setPage(1);
    }
  }, [listKey, activeListKey]);

  const latestRequest = useRef(0);
  // Chosen for the jobs that were on show, and it cannot be changed once saved.
  useEffect(() => setLossType(""), [listKey, requestPage]);

  const fetchItems = useCallback(async () => {
    const request = ++latestRequest.current;
    const isLatest = () => request === latestRequest.current;
    try {
      setLoading(true);
      setError(null);
      const params = new URLSearchParams({
        source,
        page: String(requestPage),
        pageSize: String(DASHBOARD_LIST_PAGE_SIZE),
      });
      if (searchTerm.trim()) params.set("search", searchTerm.trim());

      const res = await fetch(`/api/synced/jobs?${params.toString()}`);
      if (!res.ok) {
        const body = await res.json().catch(() => ({}));
        if (!isLatest()) return;
        setItems([]);
        setConnected(false);
        setPagination({
          page: 1,
          pageSize: DASHBOARD_LIST_PAGE_SIZE,
          total: 0,
          totalPages: 0,
        });
        setError(apiErrorMessage(body) || body.message || "Failed to load synced jobs");
        return;
      }

      const data = (await res.json()) as SyncedListResponse<SyncedJobRow>;
      if (!isLatest()) return;
      setItems(data.items);
      setConnected(data.connected);
      setMessage(data.message);
      setPagination(data.pagination);
      if (
        data.pagination.totalPages > 0 &&
        requestPage > data.pagination.totalPages
      ) {
        setPage(data.pagination.totalPages);
      }
    } catch {
      if (!isLatest()) return;
      setItems([]);
      setError("Failed to load synced jobs");
    } finally {
      if (isLatest()) setLoading(false);
    }
  }, [source, searchTerm, requestPage]);
  // The list on show when an import is answered, not the one it started from.
  const reload = useRef(fetchItems);
  reload.current = fetchItems;

  useEffect(() => {
    void fetchItems();
  }, [fetchItems]);

  const importJob = async (row: SyncedJobRow) => {
    if (!row.canImport || row.source !== "xero") return;
    if (!lossType) {
      toast.error("Choose the type of loss above the list, then import the job");
      return;
    }
    try {
      setImporting((now) => new Set(now).add(row.id));
      const res = await fetch("/api/integrations/oauth/xero/jobs", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          jobIds: [row.externalId],
          rows: { [row.externalId]: row.id },
          connection: row.connection,
          jobType: lossType,
        }),
      });
      const result = readImportResult(
        res.status,
        await res.json().catch(() => null),
        [row.externalId],
      );
      if (result.unknown) throw new Error("No clear answer");
      if (result.failed) {
        toast.error(result.problems[0].error);
        return;
      }
      toast.success("Job imported as report");
      void reload.current();
    } catch {
      toast.error(
        "No clear answer came back, so the job may be in already. If it is still on the list, importing it again is safe: nothing is made twice.",
      );
      void reload.current();
    } finally {
      setImporting((now) => {
        const left = new Set(now);
        left.delete(row.id);
        return left;
      });
    }
  };

  if (loading) {
    return (
      <div className="flex items-center justify-center py-12">
        <div className="animate-spin rounded-full h-8 w-8 border-b-2 border-brand-harbour-500" />
      </div>
    );
  }

  if (error) {
    return (
      <div className="rounded-lg border border-red-500/40 bg-red-500/10 px-4 py-3 text-sm text-red-700 dark:text-red-300 mb-4">
        {error}
        <button type="button" className="ml-3 underline" onClick={() => void fetchItems()}>
          Retry
        </button>
      </div>
    );
  }

  if (!connected || (items.length === 0 && pagination.total === 0)) {
    return (
      <div className="rounded-lg border border-slate-200/50 dark:border-slate-700/50 bg-slate-100/30 dark:bg-slate-800/30 overflow-hidden">
        <EmptyState
          icon={<ChromePlug className="h-10 w-10" />}
          title={
            !connected
              ? `No ${source === "xero" ? "Xero" : "Ascora"} connection`
              : searchTerm
                ? "No matching synced jobs"
                : `No ${source === "xero" ? "Xero" : "Ascora"} jobs synced yet`
          }
          description={
            message ||
            (!connected
              ? "Sync from Integrations first to browse jobs here."
              : searchTerm
                ? undefined
                : "Sync from Integrations first to see jobs here.")
          }
          primaryAction={
            searchTerm
              ? undefined
              : {
                  label: "Open Integrations",
                  href: "/dashboard/integrations",
                }
          }
        />
      </div>
    );
  }

  return (
    <>
      {items.some((row) => row.canImport) && (
        <div className="mb-3">
          <LossTypeSelect
            value={lossType}
            onChange={setLossType}
            disabled={importing.size > 0}
          />
        </div>
      )}
      <div className="rounded-lg border border-slate-200/50 dark:border-slate-700/50 bg-slate-100/30 dark:bg-slate-800/30 overflow-hidden">
        <div className="sm:hidden space-y-3 p-4">
          {items.map((row) => (
            <div
              key={row.id}
              className="rounded-xl border border-slate-200/50 dark:border-slate-700/50 bg-white/50 dark:bg-slate-900/50 p-4"
            >
              <div className="font-medium text-slate-900 dark:text-white">{row.title}</div>
              {row.clientName && (
                <div className="text-sm text-slate-600 dark:text-slate-400">{row.clientName}</div>
              )}
              {row.address && (
                <div className="text-sm text-slate-500 mt-1">{row.address}</div>
              )}
              <div className="flex flex-wrap items-center gap-2 mt-3">
                {row.status && (
                  <StatusBadge
                    tone={STATUS_TONES[row.status.toUpperCase()] ?? "neutral"}
                  >
                    {row.status}
                  </StatusBadge>
                )}
                {row.claimType && (
                  <span className="text-xs text-slate-600 dark:text-slate-400">{row.claimType}</span>
                )}
                {row.totalExTax != null && (
                  <span className="text-xs text-brand-harbour-700 dark:text-brand-harbour-400">
                    ${row.totalExTax.toLocaleString()}
                  </span>
                )}
              </div>
              <div className="flex flex-wrap gap-2 mt-3">
                <Button size="sm" variant="outline" onClick={() => setDetail(row)}>
                  <ChromeEye className="h-4 w-4 mr-1" />
                  Details
                </Button>
                {row.goneFromSource && !row.importedNativeId && (
                  <span className="self-center text-xs text-amber-700 dark:text-amber-300">
                    No longer in Xero
                  </span>
                )}
                {row.canImport && (
                  <Button
                    size="sm"
                    variant="outline"
                    disabled={importing.has(row.id)}
                    onClick={() => void importJob(row)}
                  >
                    {importing.has(row.id) ? (
                      <ChromeSpinner className="h-4 w-4 mr-1 animate-spin" />
                    ) : (
                      <ChromeDownload className="h-4 w-4 mr-1" />
                    )}
                    Import
                  </Button>
                )}
                {row.importedNativeId && (
                  <Button size="sm" variant="outline" asChild>
                    <Link href={`/dashboard/reports/${row.importedNativeId}`}>
                      Open
                    </Link>
                  </Button>
                )}
              </div>
            </div>
          ))}
        </div>

        <div className="hidden sm:block overflow-x-auto">
          <table className="w-full text-sm">
            <thead>
              <tr className="border-b border-slate-200 dark:border-slate-700 bg-white/50 dark:bg-slate-900/50">
                <th className="text-left py-4 px-6 font-medium text-slate-600 dark:text-slate-400">
                  Title
                </th>
                <th className="text-left py-4 px-6 font-medium text-slate-600 dark:text-slate-400">
                  Client
                </th>
                <th className="text-left py-4 px-6 font-medium text-slate-600 dark:text-slate-400">
                  Status
                </th>
                <th className="text-left py-4 px-6 font-medium text-slate-600 dark:text-slate-400">
                  Address
                </th>
                <th className="text-left py-4 px-6 font-medium text-slate-600 dark:text-slate-400">
                  Value
                </th>
                <th className="text-left py-4 px-6 font-medium text-slate-600 dark:text-slate-400">
                  Actions
                </th>
              </tr>
            </thead>
            <tbody>
              {items.map((row) => (
                <tr key={row.id} className="border-b border-slate-200/80 dark:border-slate-800/80">
                  <td className="py-4 px-6 text-slate-900 dark:text-white font-medium">
                    {row.title}
                    {row.importedNativeId && (
                      <span className="ml-2 text-xs text-emerald-700 dark:text-emerald-400">
                        Imported
                      </span>
                    )}
                  </td>
                  <td className="py-4 px-6 text-slate-600 dark:text-slate-400">
                    {row.clientName || "—"}
                  </td>
                  <td className="py-4 px-6">
                    {row.status ? (
                      <StatusBadge
                        tone={
                          STATUS_TONES[row.status.toUpperCase()] ?? "neutral"
                        }
                      >
                        {row.status}
                      </StatusBadge>
                    ) : (
                      "—"
                    )}
                  </td>
                  <td className="py-4 px-6 text-slate-600 dark:text-slate-400 max-w-xs truncate">
                    {row.address || "—"}
                  </td>
                  <td className="py-4 px-6 text-slate-600 dark:text-slate-400">
                    {row.totalExTax != null
                      ? `$${row.totalExTax.toLocaleString()}`
                      : "—"}
                  </td>
                  <td className="py-4 px-6">
                    <div className="flex items-center gap-2">
                      <button
                        type="button"
                        aria-label={`View details for ${row.title}`}
                        className="inline-flex items-center justify-center min-h-[44px] min-w-[44px] px-3 rounded-lg border border-slate-200 dark:border-slate-700 hover:bg-slate-200/50 dark:hover:bg-slate-700/50 transition-colors text-xs"
                        onClick={() => setDetail(row)}
                      >
                        <ChromeEye size={16} />
                      </button>
                      {row.goneFromSource && !row.importedNativeId && (
                        <span className="text-xs text-amber-700 dark:text-amber-300">
                          No longer in Xero
                        </span>
                      )}
                      {row.canImport && (
                        <button
                          type="button"
                          aria-label={`Import ${row.title}`}
                          disabled={importing.has(row.id)}
                          className="inline-flex items-center justify-center min-h-[44px] min-w-[44px] px-3 rounded-lg border border-slate-200 dark:border-slate-700 hover:bg-slate-200/50 dark:hover:bg-slate-700/50 transition-colors text-xs disabled:opacity-50"
                          onClick={() => void importJob(row)}
                        >
                          {importing.has(row.id) ? (
                            <ChromeSpinner size={16} className="animate-spin" />
                          ) : (
                            <ChromeDownload size={16} />
                          )}
                        </button>
                      )}
                      {row.importedNativeId && (
                        <Link
                          href={`/dashboard/reports/${row.importedNativeId}`}
                          aria-label={`Open imported report ${row.title}`}
                          className="inline-flex items-center justify-center min-h-[44px] px-3 rounded-lg border border-slate-200 dark:border-slate-700 hover:bg-slate-200/50 dark:hover:bg-slate-700/50 transition-colors text-xs"
                        >
                          Open
                        </Link>
                      )}
                    </div>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </div>

      <ListPagination
        page={pagination.page}
        pageSize={pagination.pageSize}
        total={pagination.total}
        onPageChange={setPage}
        noun="jobs"
      />

      <Dialog open={!!detail} onOpenChange={(open) => !open && setDetail(null)}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>{detail?.title}</DialogTitle>
            <DialogDescription>
              Synced from {detail?.source === "xero" ? "Xero" : "Ascora"}
            </DialogDescription>
          </DialogHeader>
          {detail && (
            <dl className="space-y-3 text-sm">
              <div>
                <dt className="text-slate-500">Client</dt>
                <dd>{detail.clientName || "—"}</dd>
              </div>
              <div>
                <dt className="text-slate-500">Status</dt>
                <dd>{detail.status || "—"}</dd>
              </div>
              <div>
                <dt className="text-slate-500">Address</dt>
                <dd>{detail.address || "—"}</dd>
              </div>
              <div>
                <dt className="text-slate-500">Claim type</dt>
                <dd>{detail.claimType || "—"}</dd>
              </div>
              <div>
                <dt className="text-slate-500">Value (ex tax)</dt>
                <dd>
                  {detail.totalExTax != null
                    ? `$${detail.totalExTax.toLocaleString()}`
                    : "—"}
                </dd>
              </div>
              <div>
                <dt className="text-slate-500">Description</dt>
                <dd className="whitespace-pre-wrap">
                  {detail.description || "—"}
                </dd>
              </div>
              <div>
                <dt className="text-slate-500">External ID</dt>
                <dd className="font-mono text-xs">{detail.externalId}</dd>
              </div>
            </dl>
          )}
        </DialogContent>
      </Dialog>
    </>
  );
}
