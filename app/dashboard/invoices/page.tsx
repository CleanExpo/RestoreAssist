"use client";

import {
  getEffectiveStatus,
  getStatusConfig,
  isDraft,
  isCancelled,
} from "@/lib/invoice-status";
import {
  AlertCircle,
  CheckCircle,
  Clock,
  DollarSign,
  Download,
  FileText,
  Plus,
  Search,
  Trash2,

} from "lucide-react";
import { useSession } from "next-auth/react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { useState } from "react";
import { useFetch } from "@/lib/hooks/useFetch";
import { useFetchWithError } from "@/lib/client/useFetchWithError";
import { DashboardListErrorBanner } from "@/components/dashboard/DashboardListErrorBanner";
import { formatCurrencyCents, formatDate } from "@/lib/formatters";
import {
  collectFailedLabels,
  formatDeleteFailureMessage,
} from "@/lib/bulk-delete-message";
import toast from "react-hot-toast";
import { EMAIL_NOT_CONFIRMED, lastEmailUnconfirmed } from "@/lib/invoices/email-not-confirmed";
import { deleteInvoiceUrl } from "@/lib/invoices/delete-invoice-url";
import { EmptyState } from "@/components/EmptyState";
import { Skeleton } from "@/components/ui/skeleton";
import { DeleteConfirmationDialog } from "@/components/DeleteConfirmationDialog";
import { DashboardListPageHeader } from "@/app/dashboard/components/DashboardListPageHeader";
import { SimpleDashboardPageFrame } from "@/app/dashboard/components/SimpleDashboardPageFrame";
import { workspaceHubLinks } from "@/lib/dashboard/workspace-secondary-links";
import { useOrganizationGst } from "@/hooks/use-organization-gst";
import { writtenDay } from "@/lib/invoices/written-day";
import { dayIn } from "@/lib/locale/zoned-day";
import { inOneCurrency } from "@/lib/invoices/in-one-currency";

interface Invoice {
  updatedAt?: string;
  id: string;
  invoiceNumber: string;
  status: string;
  customerName: string;
  invoiceDate: string;
  dueDate: string;
  totalIncGST: number;
  amountPaid: number;
  amountDue: number;
  // RA-1553 — surface external accounting-software sync state so users
  // see a FAILED Xero/QuickBooks push instead of assuming success.
  externalSyncStatus?: "PENDING" | "SYNCED" | "FAILED" | null;
  externalSyncProvider?: string | null;
  externalSyncError?: string | null;
  viewedDate?: string | null;
  emails?: { emailType: string; sentAt: string; resendEmailId: string | null }[];
  _count: {
    lineItems: number;
    payments: number;
  };
}

export default function InvoicesPage() {
  const { data: _session, status } = useSession();
  const router = useRouter();

  const { today: usualToday } = useOrganizationGst();
  const [search, setSearch] = useState("");
  const [statusFilter, setStatusFilter] = useState("");

  // Build dynamic URL — null when session not yet authenticated (skips fetch)
  const invoiceParams = new URLSearchParams();
  if (search) invoiceParams.append("search", search);
  if (statusFilter) invoiceParams.append("status", statusFilter);
  const invoiceUrl =
    status === "authenticated" ? `/api/invoices?${invoiceParams}` : null;

  const {
    data: invoiceData,
    loading,
    error: fetchError,
    refetch: refetchInvoices,
  } = useFetchWithError<{ invoices: Invoice[]; timeZone?: string }>(invoiceUrl);
  const invoices = invoiceData?.invoices ?? [];
  const timeZone = invoiceData?.timeZone;
  const today = () => (timeZone ? dayIn(new Date(), timeZone) : usualToday());

  const {
    data: statsApiData,
    error: statsError,
    refetch: refetchStats,
  } = useFetch<{
    stats: {
      totalRevenue: number;
      outstanding: number;
      overdue: number;
      paidThisMonth: number;
      draftTotal: number;
    };
    currency?: string;
    otherCurrencies?: string[];
  }>(status === "authenticated" ? "/api/invoices/analytics" : null);

  // Stats derived from useFetch above — never invent zeros on error
  const stats = statsError
    ? null
    : (statsApiData?.stats ?? null);

  // Bulk delete: selected invoice IDs (only DRAFT/CANCELLED can be deleted)
  // Each as it was when it was ticked: a newer version of it was not chosen.
  const [selectedIds, setSelectedIds] = useState<Map<string, Invoice>>(new Map());
  const [showDeleteDialog, setShowDeleteDialog] = useState(false);
  const [deleting, setDeleting] = useState(false);

  const canDeleteInvoice = (invoice: Invoice) =>
    isDraft(invoice.status) || isCancelled(invoice.status);
  const deletableInvoices = invoices.filter(canDeleteInvoice);
  // Those on the list, as they were when they were ticked. One that a search or
  // a filter hides is neither counted nor deleted.
  const chosen = invoices.flatMap(({ id }) => selectedIds.get(id) ?? []);
  const selectedCount = chosen.length;
  const allDeletableSelected =
    deletableInvoices.length > 0 &&
    deletableInvoices.every((inv) => selectedIds.has(inv.id));

  const toggleSelect = (id: string, invoice: Invoice) => {
    if (!canDeleteInvoice(invoice)) return;
    setSelectedIds((prev) => {
      const next = new Map(prev);
      if (next.has(id)) next.delete(id);
      else next.set(id, invoice);
      return next;
    });
  };

  const toggleSelectAllDeletable = () => {
    if (allDeletableSelected) {
      setSelectedIds(new Map());
    } else {
      // One ticked earlier stays the version that was ticked.
      setSelectedIds((prev) =>
        new Map(deletableInvoices.map((inv) => [inv.id, prev.get(inv.id) ?? inv])));
    }
  };

  const openDeleteDialog = () => {
    if (selectedCount === 0) return;
    setShowDeleteDialog(true);
  };

  const handleBulkDelete = async () => {
    if (selectedCount === 0) return;
    setDeleting(true);
    try {
      const results = await Promise.allSettled(
        chosen.map((invoice) => fetch(deleteInvoiceUrl(invoice), { method: "DELETE" })),
      );
      // RA — itemise WHICH invoices failed (by number) instead of a bare count.
      const failedLabels = collectFailedLabels(
        chosen.map(({ id }) => id),
        results,
        (id) => selectedIds.get(id)?.invoiceNumber ?? id,
      );
      const succeeded = results.length - failedLabels.length;
      // One that has changed is ticked again by someone who has seen it.
      setSelectedIds(new Map());
      if (succeeded > 0) {
        setShowDeleteDialog(false);
        toast.success(
          succeeded === 1
            ? "Invoice deleted successfully"
            : `${succeeded} invoices deleted successfully`,
        );
        refetchInvoices();
        refetchStats();
      }
      if (failedLabels.length > 0) {
        toast.error(formatDeleteFailureMessage(failedLabels));
        // One changed since the list was loaded is shown as it is now.
        if (succeeded === 0) refetchInvoices();
      }
    } catch (e) {
      console.error("Bulk delete error:", e);
      toast.error("An error occurred while deleting invoices");
    } finally {
      setDeleting(false);
    }
  };

  // Auth redirect — keep as simple effect (not data-fetching)
  // useFetch handles the actual data load; redirect is separate concern
  if (status === "unauthenticated") {
    router.push("/login");
  }

  const getStatusBadge = (invoice: {
    status: string;
    dueDate: string;
    amountDue: number;
  }) => {
    const effective = getEffectiveStatus(invoice, today());
    const config = getStatusConfig(effective);
    return (
      <span
        className={`text-xs px-2 py-1 rounded ${config.badgeClass}`}
        title={config.description}
      >
        {config.label}
      </span>
    );
  };

  const getEmailWarning = (invoice: Invoice) =>
    lastEmailUnconfirmed(invoice) && (
      <div
        className="mt-1 inline-flex items-center rounded-full bg-warning-subtle px-2 py-0.5 text-xs font-medium text-warning-subtle-foreground"
        title={EMAIL_NOT_CONFIRMED}
      >
        Email not confirmed
      </div>
    );

  return (
    <SimpleDashboardPageFrame className="space-y-6 pb-10 pt-2">
      <DashboardListPageHeader
        className="mb-6"
        eyebrow="Simple workspace"
        title="Invoices"
        description="Bill completed work, track payments, and sync to accounting."
        icon={<FileText className="h-7 w-7 text-brand-harbour-500" aria-hidden />}
        primaryAction={
          <Link
            href="/dashboard/invoices/new"
            className="flex min-h-11 w-full items-center justify-center gap-2 rounded-lg bg-gradient-to-r from-blue-600 to-brand-harbour-600 px-4 py-2 font-medium text-white transition-transform hover:scale-[1.02] sm:w-auto"
          >
            <Plus className="h-5 w-5" aria-hidden />
            New invoice
          </Link>
        }
        secondaryLinks={[
          ...workspaceHubLinks({ omitHref: "/dashboard/invoices" }),
          // RA-8081: credit notes had no link from the Invoices list.
          { href: "/dashboard/invoices/credit-notes", label: "Credit notes" },
        ]}
      />

      {/* Stats Cards (amounts in cents, divide by 100 for display) */}
      <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-5 gap-6 mb-6">
        {statsError && (
          <div className="md:col-span-2 lg:col-span-5 flex items-center justify-between gap-4 rounded-lg border border-amber-500/40 bg-amber-500/10 px-4 py-3 text-amber-700 dark:text-amber-300">
            <span className="text-sm">
              Invoice analytics unavailable — totals hidden until retry
            </span>
            <button
              type="button"
              onClick={() => void refetchStats()}
              className="flex-shrink-0 rounded px-3 py-1 text-sm border border-amber-500/40 hover:bg-amber-500/20 transition-colors"
            >
              Retry
            </button>
          </div>
        )}
        <div className="bg-white dark:bg-slate-800 border border-slate-200 dark:border-slate-700 rounded-lg p-6">
          <div className="flex items-center gap-4">
            <div className="p-3 bg-green-500/10 rounded-lg">
              <DollarSign className="h-6 w-6 text-success" />
            </div>
            <div>
              <div className="text-2xl font-bold text-slate-900 dark:text-white">
                {stats ? formatCurrencyCents(stats.totalRevenue) : "—"}
              </div>
              <div className="text-sm text-slate-500 dark:text-slate-400">
                Total Revenue
              </div>
            </div>
          </div>
        </div>

        <div className="bg-white dark:bg-slate-800 border border-slate-200 dark:border-slate-700 rounded-lg p-6">
          <div className="flex items-center gap-4">
            <div className="p-3 bg-slate-500/10 rounded-lg">
              <FileText className="h-6 w-6 text-slate-500" />
            </div>
            <div>
              <div className="text-2xl font-bold text-slate-900 dark:text-white">
                {stats ? formatCurrencyCents(stats.draftTotal) : "—"}
              </div>
              <div className="text-sm text-slate-500 dark:text-slate-400">
                Drafts
              </div>
            </div>
          </div>
        </div>

        <div className="bg-white dark:bg-slate-800 border border-slate-200 dark:border-slate-700 rounded-lg p-6">
          <div className="flex items-center gap-4">
            <div className="p-3 bg-amber-500/10 rounded-lg">
              <Clock className="h-6 w-6 text-amber-500" />
            </div>
            <div>
              <div className="text-2xl font-bold text-slate-900 dark:text-white">
                {stats ? formatCurrencyCents(stats.outstanding) : "—"}
              </div>
              <div className="text-sm text-slate-500 dark:text-slate-400">
                Outstanding
              </div>
            </div>
          </div>
        </div>

        <div className="bg-white dark:bg-slate-800 border border-slate-200 dark:border-slate-700 rounded-lg p-6">
          <div className="flex items-center gap-4">
            <div className="p-3 bg-red-500/10 rounded-lg">
              <AlertCircle className="h-6 w-6 text-destructive" />
            </div>
            <div>
              <div className="text-2xl font-bold text-slate-900 dark:text-white">
                {stats ? formatCurrencyCents(stats.overdue) : "—"}
              </div>
              <div className="text-sm text-slate-500 dark:text-slate-400">
                Overdue
              </div>
            </div>
          </div>
        </div>

        <div className="bg-white dark:bg-slate-800 border border-slate-200 dark:border-slate-700 rounded-lg p-6">
          <div className="flex items-center gap-4">
            <div className="p-3 bg-brand-harbour-500/10 rounded-lg">
              <CheckCircle className="h-6 w-6 text-brand-harbour-500" />
            </div>
            <div>
              <div className="text-2xl font-bold text-slate-900 dark:text-white">
                {stats ? formatCurrencyCents(stats.paidThisMonth) : "—"}
              </div>
              <div className="text-sm text-slate-500 dark:text-slate-400">
                Paid This Month
              </div>
            </div>
          </div>
        </div>
      </div>

      {!statsError && inOneCurrency(statsApiData) && (
        <p className="-mt-3 mb-6 text-sm text-slate-500 dark:text-slate-400">
          {inOneCurrency(statsApiData)}
        </p>
      )}

      {/* Search, Filters, and Bulk Actions */}
      <div className="flex flex-col md:flex-row gap-4 mb-6 items-start md:items-center">
        <div className="flex-1 w-full md:max-w-md relative">
          <Search className="absolute left-3 top-1/2 -translate-y-1/2 h-5 w-5 text-slate-500 dark:text-slate-400" />
          <input
            type="text"
            aria-label="Search invoices"
            value={search}
            onChange={(e) => setSearch(e.target.value)}
            placeholder="Search invoices..."
            className="w-full pl-10 pr-4 py-2 bg-white dark:bg-slate-800 border border-slate-300 dark:border-slate-700 rounded-lg text-slate-900 dark:text-white placeholder-slate-400 focus:outline-none focus:ring-2 focus:ring-brand-harbour-500"
          />
        </div>
        <select
          value={statusFilter}
          onChange={(e) => setStatusFilter(e.target.value)}
          className="px-4 py-2 bg-white dark:bg-slate-800 border border-slate-300 dark:border-slate-700 rounded-lg text-slate-900 dark:text-white focus:outline-none focus:ring-2 focus:ring-brand-harbour-500"
        >
          <option value="">All Status</option>
          <option value="DRAFT">Draft</option>
          <option value="SENT">Sent</option>
          <option value="VIEWED">Viewed</option>
          <option value="PARTIALLY_PAID">Partially Paid</option>
          <option value="PAID">Paid</option>
          <option value="OVERDUE">Overdue</option>
        </select>
        {selectedCount > 0 && (
          <div className="flex items-center gap-2">
            <span className="text-sm text-slate-600 dark:text-slate-400">
              {selectedCount} selected
            </span>
            <button
              type="button"
              onClick={() => setSelectedIds(new Map())}
              className="px-3 py-1.5 text-sm border border-slate-300 dark:border-slate-600 rounded-lg text-slate-700 dark:text-slate-300 hover:bg-slate-50 dark:hover:bg-slate-700 transition-colors"
            >
              Clear
            </button>
            <button
              type="button"
              onClick={openDeleteDialog}
              className="flex items-center gap-2 px-4 py-2 bg-red-600 hover:bg-red-700 text-white rounded-lg font-medium transition-colors"
            >
              <Trash2 className="h-4 w-4" />
              Delete selected
            </button>
          </div>
        )}
      </div>

      {/* Fetch error */}
      {fetchError && !loading && (
        <DashboardListErrorBanner
          resourceLabel="invoices"
          error={fetchError}
          onRetry={refetchInvoices}
        />
      )}

      {/* Invoice Table */}
      {fetchError && !loading ? null : loading ? (
        <div className="bg-white dark:bg-slate-800 border border-slate-200 dark:border-slate-700 rounded-lg overflow-hidden divide-y divide-slate-200 dark:divide-slate-700">
          {Array.from({ length: 5 }).map((_, i) => (
            <div key={i} className="flex items-center gap-4 px-4 py-3">
              <Skeleton className="h-4 w-28" />
              <Skeleton className="h-4 w-40 flex-1" />
              <Skeleton className="h-5 w-20 rounded-full" />
              <Skeleton className="h-4 w-20" />
              <Skeleton className="h-4 w-16" />
              <Skeleton className="h-8 w-8 rounded" />
            </div>
          ))}
        </div>
      ) : invoices.length === 0 ? (
        <EmptyState
          icon={<FileText className="h-10 w-10" aria-hidden />}
          title="No invoices found"
          primaryAction={{
            label: "Create your first invoice",
            href: "/dashboard/invoices/new",
          }}
        />
      ) : (
        <div className="bg-white dark:bg-slate-800 border border-slate-200 dark:border-slate-700 rounded-lg overflow-hidden">
          {/* Mobile card layout — hidden at sm and above */}
          <div className="sm:hidden divide-y divide-slate-200 dark:divide-slate-700">
            {invoices.map((invoice) => (
              <div
                key={invoice.id}
                className="px-4 py-3 flex items-start justify-between gap-3 cursor-pointer hover:bg-slate-50 dark:hover:bg-slate-700/30"
                onClick={() => router.push(`/dashboard/invoices/${invoice.id}`)}
              >
                <div className="min-w-0 flex-1">
                  <div className="flex items-center gap-2 flex-wrap">
                    <span className="text-sm font-medium text-slate-900 dark:text-white truncate">
                      {invoice.invoiceNumber}
                    </span>
                    {getStatusBadge({ status: invoice.status, dueDate: invoice.dueDate, amountDue: invoice.amountDue })}
                    {getEmailWarning(invoice)}
                  </div>
                  <div className="text-sm text-slate-600 dark:text-slate-300 mt-0.5 truncate">
                    {invoice.customerName}
                  </div>
                  <div className="text-xs text-slate-500 dark:text-slate-400 mt-0.5">
                    Due {formatDate(writtenDay(invoice.dueDate))}
                  </div>
                </div>
                <div className="text-right flex-shrink-0">
                  <div className="text-sm font-semibold text-slate-900 dark:text-white">
                    {formatCurrencyCents(invoice.totalIncGST)}
                  </div>
                  {invoice.amountPaid > 0 && (
                    <div className="text-xs text-success">
                      {formatCurrencyCents(invoice.amountPaid)} paid
                    </div>
                  )}
                </div>
              </div>
            ))}
          </div>
          {/* Desktop table — hidden below sm */}
          <div className="hidden sm:block overflow-x-auto">
            <table className="w-full">
              <thead className="bg-slate-50 dark:bg-slate-700/50">
                <tr>
                  <th className="px-4 py-3 text-left w-10">
                    {deletableInvoices.length > 0 ? (
                      <input
                        type="checkbox"
                        checked={allDeletableSelected}
                        onChange={toggleSelectAllDeletable}
                        className="rounded border-slate-300 dark:border-slate-600 text-brand-harbour-600 focus:ring-brand-harbour-500"
                        aria-label="Select all deletable invoices"
                      />
                    ) : null}
                  </th>
                  <th className="px-6 py-3 text-left text-xs font-medium text-slate-500 dark:text-slate-400 uppercase tracking-wider">
                    Invoice
                  </th>
                  <th className="px-6 py-3 text-left text-xs font-medium text-slate-500 dark:text-slate-400 uppercase tracking-wider">
                    Customer
                  </th>
                  <th className="px-6 py-3 text-left text-xs font-medium text-slate-500 dark:text-slate-400 uppercase tracking-wider">
                    Date
                  </th>
                  <th className="px-6 py-3 text-left text-xs font-medium text-slate-500 dark:text-slate-400 uppercase tracking-wider">
                    Due Date
                  </th>
                  <th className="px-6 py-3 text-left text-xs font-medium text-slate-500 dark:text-slate-400 uppercase tracking-wider">
                    Amount
                  </th>
                  <th className="px-6 py-3 text-left text-xs font-medium text-slate-500 dark:text-slate-400 uppercase tracking-wider">
                    Status
                  </th>
                  <th className="px-6 py-3 text-right text-xs font-medium text-slate-500 dark:text-slate-400 uppercase tracking-wider">
                    Actions
                  </th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-200 dark:divide-slate-700">
                {invoices.map((invoice) => (
                  <tr
                    key={invoice.id}
                    className={`hover:bg-slate-50 dark:hover:bg-slate-700/30 cursor-pointer ${selectedIds.has(invoice.id) ? "bg-brand-harbour-500/5 dark:bg-brand-harbour-500/10" : ""}`}
                    onClick={() =>
                      router.push(`/dashboard/invoices/${invoice.id}`)
                    }
                  >
                    <td
                      className="px-4 py-4 whitespace-nowrap w-10"
                      onClick={(e) => e.stopPropagation()}
                    >
                      {canDeleteInvoice(invoice) ? (
                        <input
                          type="checkbox"
                          checked={selectedIds.has(invoice.id)}
                          onChange={() => toggleSelect(invoice.id, invoice)}
                          className="rounded border-slate-300 dark:border-slate-600 text-brand-harbour-600 focus:ring-brand-harbour-500"
                          aria-label={`Select ${invoice.invoiceNumber}`}
                          onClick={(e) => e.stopPropagation()}
                        />
                      ) : null}
                    </td>
                    <td className="px-6 py-4 whitespace-nowrap">
                      <div className="text-sm font-medium text-slate-900 dark:text-white">
                        {invoice.invoiceNumber}
                      </div>
                      <div className="text-xs text-slate-500 dark:text-slate-400">
                        {invoice._count.lineItems} items
                      </div>
                    </td>
                    <td className="px-6 py-4 whitespace-nowrap">
                      <div className="text-sm text-slate-900 dark:text-white">
                        {invoice.customerName}
                      </div>
                    </td>
                    <td className="px-6 py-4 whitespace-nowrap text-sm text-slate-500 dark:text-slate-400">
                      {formatDate(writtenDay(invoice.invoiceDate))}
                    </td>
                    <td className="px-6 py-4 whitespace-nowrap text-sm text-slate-500 dark:text-slate-400">
                      {formatDate(writtenDay(invoice.dueDate))}
                    </td>
                    <td className="px-6 py-4 whitespace-nowrap">
                      <div className="text-sm font-medium text-slate-900 dark:text-white">
                        {formatCurrencyCents(invoice.totalIncGST)}
                      </div>
                      {invoice.amountPaid > 0 && (
                        <div className="text-xs text-success">
                          {formatCurrencyCents(invoice.amountPaid)} paid
                        </div>
                      )}
                    </td>
                    <td className="px-6 py-4 whitespace-nowrap">
                      {getStatusBadge({
                        status: invoice.status,
                        dueDate: invoice.dueDate,
                        amountDue: invoice.amountDue,
                      })}
                      {getEmailWarning(invoice)}
                      {invoice.externalSyncStatus === "FAILED" && (
                        <div
                          className="mt-1 inline-flex items-center gap-1 rounded-full bg-warning-subtle px-2 py-0.5 text-xs font-medium text-warning-subtle-foreground"
                          title={invoice.externalSyncError ?? "Sync failed"}
                        >
                          {invoice.externalSyncProvider ?? "Accounting"} sync
                          failed
                        </div>
                      )}
                    </td>
                    <td className="px-6 py-4 whitespace-nowrap text-right text-sm">
                      <button
                        onClick={(e) => {
                          e.stopPropagation();
                          window.open(
                            `/api/invoices/${invoice.id}/pdf`,
                            "_blank",
                          );
                        }}
                        className="text-brand-harbour-500 hover:text-brand-harbour-600"
                      >
                        <Download className="h-5 w-5" />
                      </button>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
      )}

      <DeleteConfirmationDialog
        open={showDeleteDialog}
        onOpenChange={setShowDeleteDialog}
        onConfirm={handleBulkDelete}
        title={`Delete ${selectedCount} invoice${selectedCount !== 1 ? "s" : ""}?`}
        description="Only draft and cancelled invoices can be deleted."
        itemCount={selectedCount}
        isLoading={deleting}
      />
    </SimpleDashboardPageFrame>
  );
}
