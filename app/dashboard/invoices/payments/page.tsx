"use client";

import toast from "react-hot-toast";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Checkbox } from "@/components/ui/checkbox";
import { Input } from "@/components/ui/input";
import { Skeleton } from "@/components/ui/skeleton";
import {
  ArrowLeft,
  Calendar,
  CheckCircle2,
  Clock,
  Download,
  DollarSign,
  Search,
} from "lucide-react";
import Link from "next/link";
import { useCallback, useEffect, useRef, useState } from "react";
import { paymentAmountToDollars } from "@/lib/invoices/payment-amount";
import { toCsv } from "@/lib/csv/csv-cell";
import { readAllPages } from "@/lib/client/read-all-pages";
import { dayIn } from "@/lib/locale/zoned-day";

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

interface Payment {
  id: string;
  paymentDate: string;
  /** The invoice's own date, to tell how long the money took. */
  invoiceDate: string;
  invoiceId: string;
  invoiceNumber: string;
  clientName: string;
  paymentMethod: string;
  reference: string | null;
  amount: number; // dollars (API cents divided by 100)
  currency: string;
  reconciled: boolean;
  reconciledAt: string | null;
  externalProvider: string | null;
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/** With its currency in front when there is more than one to tell apart. */
function formatCurrency(amount: number, currency = ""): string {
  return `${currency && `${currency} `}${amount < 0 ? "-" : ""}$${Math.abs(amount).toFixed(2)}`;
}

interface PaymentsPage {
  payments: any[];
  next?: string | null;
  truncated?: boolean;
  /** Where the business keeps its days. */
  timeZone: string;
}

function formatDate(dateStr: string): string {
  if (!dateStr) return "—";
  const [yyyy, mm, dd] = dateStr.split("-");
  return `${dd}/${mm}/${yyyy}`;
}

const METHOD_LABELS: Record<string, string> = {
  BANK_TRANSFER: "Bank Transfer",
  CHEQUE: "Cheque",
  STRIPE: "Stripe",
  CASH: "Cash",
  CREDIT_CARD: "Credit Card",
  PAYPAL: "PayPal",
  EXTERNAL: "External",
  OTHER: "Other",
  EFT: "EFT",
};

const METHOD_COLOURS: Record<string, string> = {
  BANK_TRANSFER: "bg-info-subtle text-info-subtle-foreground",
  CHEQUE: "bg-warning-subtle text-warning-subtle-foreground",
  STRIPE: "bg-purple-100 text-purple-800",
  CASH: "bg-success-subtle text-success-subtle-foreground",
  CREDIT_CARD: "bg-destructive-subtle text-destructive-subtle-foreground",
  PAYPAL: "bg-info-subtle text-info-subtle-foreground",
  EXTERNAL: "bg-slate-100 text-slate-800",
  EFT: "bg-teal-100 text-teal-800",
  OTHER: "bg-slate-100 text-slate-800",
};

function methodLabel(method: string): string {
  return METHOD_LABELS[method] ?? method;
}

function methodColour(method: string): string {
  return METHOD_COLOURS[method] ?? "bg-slate-100 text-slate-800";
}

const PAGE_SIZE = 25;

// ---------------------------------------------------------------------------
// Component
// ---------------------------------------------------------------------------

export default function PaymentRegisterPage() {
  const [allPayments, setAllPayments] = useState<Payment[]>([]);
  const [timeZone, setTimeZone] = useState<string>();
  /** Being ticked or unticked, and not yet confirmed. */
  const [saving, setSaving] = useState<ReadonlySet<string>>(new Set());
  /** The load on its way. An older one that is slow must not replace it. */
  const loadId = useRef(0);
  const loadsUnderWay = useRef(0);
  const [loading, setLoading] = useState(true);
  const [fetchError, setFetchError] = useState<string | null>(null);

  // Filters
  const [fromDate, setFromDate] = useState("");
  const [toDate, setToDate] = useState("");
  const [methodFilter, setMethodFilter] = useState("ALL");
  const [reconciledFilter, setReconciledFilter] = useState("ALL");
  const [search, setSearch] = useState("");

  // Pagination
  const [page, setPage] = useState(1);

  // ---------------------------------------------------------------------------
  // Data fetching
  // ---------------------------------------------------------------------------

  const fetchPayments = useCallback(async () => {
    const load = ++loadId.current;
    loadsUnderWay.current++;
    setLoading(true);
    setFetchError(null);
    try {
      const params = new URLSearchParams();
      if (fromDate) params.set("from", fromDate);
      if (toDate) params.set("to", toDate);
      if (methodFilter !== "ALL") params.set("method", methodFilter);
      if (reconciledFilter !== "ALL")
        params.set(
          "reconciled",
          reconciledFilter === "RECONCILED" ? "true" : "false",
        );

      // Every page of them: the totals and the export are of them all.
      const pages = await readAllPages<PaymentsPage>(
        `/api/invoices/payments?${params}`,
        (body): body is PaymentsPage =>
          Array.isArray(body?.payments) && typeof body.timeZone === "string",
        "Failed to load payments",
        () => load === loadId.current,
      );
      if (!pages) return;
      const received = pages.flatMap(({ payments }) => payments);

      // Normalise API shape → our Payment interface
      const normalised: Payment[] = received.map(
        (p: any) => ({
          id: p.id,
          paymentDate: p.paymentDate ? p.paymentDate.substring(0, 10) : "",
          invoiceDate: p.invoice?.invoiceDate ? p.invoice.invoiceDate.substring(0, 10) : "",
          invoiceId: p.invoice?.id ?? p.invoiceId ?? "",
          invoiceNumber: p.invoice?.invoiceNumber ?? "",
          clientName: p.invoice?.customerName ?? "",
          paymentMethod: p.paymentMethod,
          reference: p.reference ?? null,
          amount: paymentAmountToDollars(p.amount),
          currency: p.currency ?? "AUD",
          reconciled: p.reconciled,
          reconciledAt: p.reconciledAt
            ? p.reconciledAt.substring(0, 10)
            : null,
          externalProvider: p.externalProvider ?? null,
        }),
      );

      setAllPayments(normalised);
      setTimeZone(pages[0].timeZone);
    } catch (err) {
      if (load !== loadId.current) return;
      setAllPayments([]);
      setFetchError(
        err instanceof Error ? err.message : "Failed to load payments",
      );
    } finally {
      loadsUnderWay.current--;
      if (load === loadId.current) setLoading(false);
    }
  }, [fromDate, toDate, methodFilter, reconciledFilter]);
  const newestFetch = useRef(fetchPayments);
  newestFetch.current = fetchPayments;

  useEffect(() => {
    fetchPayments();
  }, [fetchPayments]);

  // Reset to page 1 when filters/search change
  useEffect(() => {
    setPage(1);
  }, [fromDate, toDate, methodFilter, reconciledFilter, search]);

  // ---------------------------------------------------------------------------
  // Filtered + paginated data
  // ---------------------------------------------------------------------------

  // One ticked under a filter it no longer fits leaves the list once saved.
  const kept = allPayments.filter(
    (p) =>
      reconciledFilter === "ALL" ||
      saving.has(p.id) ||
      p.reconciled === (reconciledFilter === "RECONCILED"),
  );

  const filtered = kept.filter((p) => {
    if (search) {
      const q = search.toLowerCase();
      if (
        !p.invoiceNumber.toLowerCase().includes(q) &&
        !p.clientName.toLowerCase().includes(q)
      ) {
        return false;
      }
    }
    return true;
  });

  const totalPages = Math.max(1, Math.ceil(filtered.length / PAGE_SIZE));
  useEffect(() => {
    if (page > totalPages) setPage(totalPages);
  }, [page, totalPages]);
  const paginated = filtered.slice((page - 1) * PAGE_SIZE, page * PAGE_SIZE);

  // ---------------------------------------------------------------------------
  // Stats (computed from unfiltered allPayments, scoped to current month)
  // ---------------------------------------------------------------------------

  // What was loaded last is not what the filters now ask for, and what could not
  // be loaded is not nothing.
  const known = !loading && !fetchError && timeZone !== undefined;
  const today = timeZone ? dayIn(new Date(), timeZone) : "";
  const thisMonth = today.slice(0, 7);
  const mtdPayments = known ? kept.filter((p) => p.paymentDate.startsWith(thisMonth)) : [];

  const currencies = [...new Set(kept.map((p) => p.currency))].sort();
  const shown = (amount: number, currency: string) =>
    formatCurrency(amount, currencies.length > 1 ? currency : "");
  // Each currency on its own: dollars of two countries don't add up.
  const receivedMTD = (currencies.length ? currencies : ["AUD"]).map((currency) =>
    shown(
      mtdPayments.reduce((cents, p) => (p.currency === currency ? cents + Math.round(p.amount * 100) : cents), 0) / 100,
      currency,
    ),
  );
  const unreconciledCount = kept.filter((p) => !p.reconciled).length;
  const mtdCount = mtdPayments.length;

  // From the day on the invoice to the day the money came.
  const avgDaysToPay = (() => {
    const withDates = kept.filter(
      (p) => p.paymentDate && p.invoiceDate,
    );
    if (withDates.length === 0) return 0;
    const total = withDates.reduce((sum, p) => {
      const diff =
        new Date(p.paymentDate).getTime() - new Date(p.invoiceDate).getTime();
      return sum + Math.max(0, Math.round(diff / 86400000));
    }, 0);
    return Math.round(total / withDates.length);
  })();

  // ---------------------------------------------------------------------------
  // Reconciliation toggle
  // ---------------------------------------------------------------------------

  const handleReconcileToggle = async (paymentId: string, current: boolean) => {
    const newValue = !current;
    setSaving((now) => new Set(now).add(paymentId));

    // Optimistic update
    setAllPayments((prev) =>
      prev.map((p) =>
        p.id === paymentId
          ? {
              ...p,
              reconciled: newValue,
              reconciledAt: newValue
                ? new Date().toISOString().substring(0, 10)
                : null,
            }
          : p,
      ),
    );

    try {
      const res = await fetch(`/api/invoices/payments/${paymentId}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ id: paymentId, reconciled: newValue }),
      });
      if (!res.ok) throw new Error("PATCH failed");
      // A list asked for before this was saved can have come, or can still
      // come, with how it was.
      setAllPayments((prev) =>
        prev.map((p) => (p.id === paymentId ? { ...p, reconciled: newValue } : p)),
      );
      if (loadsUnderWay.current > 0) void newestFetch.current();
    } catch {
      // Revert optimistic update
      setAllPayments((prev) =>
        prev.map((p) =>
          p.id === paymentId
            ? {
                ...p,
                reconciled: current,
                reconciledAt: current ? (p.reconciledAt ?? null) : null,
              }
            : p,
        ),
      );
      toast.error("Failed to update reconciliation status. Please try again.");
    } finally {
      setSaving((now) => {
        const left = new Set(now);
        left.delete(paymentId);
        return left;
      });
    }
  };

  // ---------------------------------------------------------------------------
  // CSV export
  // ---------------------------------------------------------------------------

  const handleExportCSV = () => {
    const headers = [
      "Date",
      "Invoice #",
      "Client",
      "Method",
      "Reference",
      "Amount",
      "Currency",
      "Reconciled",
      "Source",
    ];
    const rows = filtered.map((p) => [
      formatDate(p.paymentDate),
      p.invoiceNumber,
      p.clientName,
      methodLabel(p.paymentMethod),
      p.reference ?? "",
      p.amount.toFixed(2),
      p.currency,
      p.reconciled ? "Yes" : "No",
      p.externalProvider ?? "Manual",
    ]);

    const csvContent = toCsv([headers, ...rows]);

    const blob = new Blob([csvContent], { type: "text/csv;charset=utf-8;" });
    const url = URL.createObjectURL(blob);
    const link = document.createElement("a");
    link.href = url;
    link.download = `payment-register-${today}.csv`;
    link.click();
    URL.revokeObjectURL(url);
  };

  // ---------------------------------------------------------------------------
  // Render
  // ---------------------------------------------------------------------------

  return (
    <div className="max-w-9xl mx-auto px-4 sm:px-6 lg:px-8 py-8 space-y-6">
      {/* Header */}
      <div className="flex items-center justify-between">
        <div>
          <nav className="flex items-center gap-2 text-sm text-muted-foreground mb-1">
            <Link
              href="/dashboard/invoices"
              className="hover:text-foreground flex items-center gap-1 transition-colors"
            >
              <ArrowLeft className="h-3.5 w-3.5" />
              Invoices
            </Link>
            <span>/</span>
            <span className="text-foreground font-medium">
              Payment Register
            </span>
          </nav>
          <h1 className="text-2xl font-bold tracking-tight">
            Payment Register
          </h1>
        </div>
        <Button
          onClick={handleExportCSV}
          variant="outline"
          className="gap-2"
          disabled={!known || saving.size > 0 || filtered.length === 0}
        >
          <Download className="h-4 w-4" />
          Export CSV
        </Button>
      </div>

      {fetchError && !loading && (
        <div className="flex items-center justify-between gap-4 rounded-lg border border-destructive/40 bg-destructive/10 px-4 py-3 text-destructive">
          <span className="text-sm">Failed to load payments — {fetchError}</span>
          <Button
            type="button"
            variant="outline"
            size="sm"
            onClick={() => void fetchPayments()}
            className="flex-shrink-0"
          >
            Retry
          </Button>
        </div>
      )}

      {/* Stat cards */}
      <div className="grid grid-cols-2 lg:grid-cols-4 gap-4">
        <Card>
          <CardHeader className="pb-2">
            <CardTitle className="text-sm font-medium text-muted-foreground flex items-center gap-2">
              <DollarSign className="h-4 w-4" />
              Total Received (MTD)
            </CardTitle>
          </CardHeader>
          <CardContent>
            <p className="text-2xl font-bold">
              {known ? receivedMTD.map((line) => <span key={line} className="block">{line}</span>) : "—"}
            </p>
          </CardContent>
        </Card>

        <Card>
          <CardHeader className="pb-2">
            <CardTitle className="text-sm font-medium text-muted-foreground flex items-center gap-2">
              <CheckCircle2 className="h-4 w-4" />
              Unreconciled
            </CardTitle>
          </CardHeader>
          <CardContent>
            <p className="text-2xl font-bold">{known ? unreconciledCount : "—"}</p>
          </CardContent>
        </Card>

        <Card>
          <CardHeader className="pb-2">
            <CardTitle className="text-sm font-medium text-muted-foreground flex items-center gap-2">
              <Clock className="h-4 w-4" />
              Avg Days to Pay
            </CardTitle>
          </CardHeader>
          <CardContent>
            <p className="text-2xl font-bold">{known ? avgDaysToPay : "—"}</p>
          </CardContent>
        </Card>

        <Card>
          <CardHeader className="pb-2">
            <CardTitle className="text-sm font-medium text-muted-foreground flex items-center gap-2">
              <Calendar className="h-4 w-4" />
              This Month's Payments
            </CardTitle>
          </CardHeader>
          <CardContent>
            <p className="text-2xl font-bold">{known ? mtdCount : "—"}</p>
          </CardContent>
        </Card>
      </div>

      {/* Filter bar */}
      <Card>
        <CardContent className="pt-4">
          <div className="flex flex-wrap gap-3 items-end">
            {/* Date from */}
            <div className="flex flex-col gap-1">
              <label className="text-xs text-muted-foreground font-medium">
                From
              </label>
              <Input
                type="date"
                value={fromDate}
                onChange={(e) => setFromDate(e.target.value)}
                className="w-36"
              />
            </div>

            {/* Date to */}
            <div className="flex flex-col gap-1">
              <label className="text-xs text-muted-foreground font-medium">
                To
              </label>
              <Input
                type="date"
                value={toDate}
                onChange={(e) => setToDate(e.target.value)}
                className="w-36"
              />
            </div>

            {/* Payment method */}
            <div className="flex flex-col gap-1">
              <label className="text-xs text-muted-foreground font-medium">
                Method
              </label>
              <select
                value={methodFilter}
                onChange={(e) => setMethodFilter(e.target.value)}
                className="h-9 rounded-md border border-input bg-background px-3 py-1 text-sm shadow-sm focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
              >
                <option value="ALL">All Methods</option>
                <option value="BANK_TRANSFER">Bank Transfer</option>
                <option value="CHEQUE">Cheque</option>
                <option value="STRIPE">Stripe</option>
                <option value="CASH">Cash</option>
                <option value="CREDIT_CARD">Credit Card</option>
                <option value="PAYPAL">PayPal</option>
                <option value="EXTERNAL">External</option>
                <option value="OTHER">Other</option>
              </select>
            </div>

            {/* Reconciled toggle */}
            <div className="flex flex-col gap-1">
              <label className="text-xs text-muted-foreground font-medium">
                Reconciled
              </label>
              <select
                value={reconciledFilter}
                onChange={(e) => setReconciledFilter(e.target.value)}
                className="h-9 rounded-md border border-input bg-background px-3 py-1 text-sm shadow-sm focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
              >
                <option value="ALL">All</option>
                <option value="RECONCILED">Reconciled</option>
                <option value="UNRECONCILED">Unreconciled</option>
              </select>
            </div>

            {/* Search */}
            <div className="flex flex-col gap-1 flex-1 min-w-48">
              <label className="text-xs text-muted-foreground font-medium">
                Search
              </label>
              <div className="relative">
                <Search className="absolute left-2.5 top-2.5 h-4 w-4 text-muted-foreground" />
                <Input
                  placeholder="Invoice # or client name..."
                  value={search}
                  onChange={(e) => setSearch(e.target.value)}
                  className="pl-8"
                />
              </div>
            </div>

            {/* Clear filters */}
            {(fromDate ||
              toDate ||
              methodFilter !== "ALL" ||
              reconciledFilter !== "ALL" ||
              search) && (
              <Button
                variant="ghost"
                size="sm"
                onClick={() => {
                  setFromDate("");
                  setToDate("");
                  setMethodFilter("ALL");
                  setReconciledFilter("ALL");
                  setSearch("");
                }}
              >
                Clear filters
              </Button>
            )}
          </div>
        </CardContent>
      </Card>

      {/* Table */}
      <Card>
        <div className="overflow-x-auto">
          <table className="w-full text-sm">
            <thead>
              <tr className="border-b bg-muted/50">
                <th className="px-4 py-3 text-left font-medium text-muted-foreground">
                  Date
                </th>
                <th className="px-4 py-3 text-left font-medium text-muted-foreground">
                  Invoice #
                </th>
                <th className="px-4 py-3 text-left font-medium text-muted-foreground">
                  Client
                </th>
                <th className="px-4 py-3 text-left font-medium text-muted-foreground">
                  Method
                </th>
                <th className="px-4 py-3 text-left font-medium text-muted-foreground">
                  Reference
                </th>
                <th className="px-4 py-3 text-right font-medium text-muted-foreground">
                  Amount
                </th>
                <th className="px-4 py-3 text-center font-medium text-muted-foreground">
                  Reconciled
                </th>
                <th className="px-4 py-3 text-left font-medium text-muted-foreground">
                  Source
                </th>
              </tr>
            </thead>
            <tbody>
              {loading ? (
                // Skeleton rows
                Array.from({ length: 5 }).map((_, i) => (
                  <tr key={i} className="border-b">
                    <td className="px-4 py-3">
                      <Skeleton className="h-4 w-20" />
                    </td>
                    <td className="px-4 py-3">
                      <Skeleton className="h-4 w-24" />
                    </td>
                    <td className="px-4 py-3">
                      <Skeleton className="h-4 w-36" />
                    </td>
                    <td className="px-4 py-3">
                      <Skeleton className="h-5 w-24 rounded-full" />
                    </td>
                    <td className="px-4 py-3">
                      <Skeleton className="h-4 w-32" />
                    </td>
                    <td className="px-4 py-3 text-right">
                      <Skeleton className="h-4 w-16 ml-auto" />
                    </td>
                    <td className="px-4 py-3 text-center">
                      <Skeleton className="h-4 w-4 mx-auto rounded" />
                    </td>
                    <td className="px-4 py-3">
                      <Skeleton className="h-4 w-16" />
                    </td>
                  </tr>
                ))
              ) : paginated.length === 0 ? (
                <tr>
                  <td colSpan={8} className="px-4 py-16 text-center">
                    <div className="flex flex-col items-center gap-2 text-muted-foreground">
                      <DollarSign className="h-10 w-10 opacity-30" />
                      <p className="font-medium">
                        {fetchError
                          ? "Payments could not be loaded"
                          : "No payments recorded yet"}
                      </p>
                      {!fetchError && (
                        <Link
                          href="/dashboard/invoices"
                          className="text-sm text-primary hover:underline"
                        >
                          Go to Invoices
                        </Link>
                      )}
                    </div>
                  </td>
                </tr>
              ) : (
                paginated.map((payment) => (
                  <tr
                    key={payment.id}
                    className="border-b hover:bg-muted/30 transition-colors"
                  >
                    <td className="px-4 py-3 whitespace-nowrap text-muted-foreground">
                      {formatDate(payment.paymentDate)}
                    </td>
                    <td className="px-4 py-3 whitespace-nowrap">
                      {payment.invoiceId ? (
                        <Link
                          href={`/dashboard/invoices/${payment.invoiceId}`}
                          className="font-mono text-primary hover:underline"
                        >
                          {payment.invoiceNumber || payment.invoiceId}
                        </Link>
                      ) : (
                        <span className="font-mono text-muted-foreground">
                          —
                        </span>
                      )}
                    </td>
                    <td className="px-4 py-3">
                      <span className="font-medium">
                        {payment.clientName || "—"}
                      </span>
                    </td>
                    <td className="px-4 py-3">
                      <span
                        className={`inline-flex items-center px-2 py-0.5 rounded-full text-xs font-medium ${methodColour(payment.paymentMethod)}`}
                      >
                        {methodLabel(payment.paymentMethod)}
                      </span>
                    </td>
                    <td className="px-4 py-3 text-muted-foreground max-w-[180px] truncate">
                      {payment.reference || "—"}
                    </td>
                    <td className="px-4 py-3 text-right font-semibold tabular-nums">
                      {shown(payment.amount, payment.currency)}
                    </td>
                    <td className="px-4 py-3 text-center">
                      <Checkbox
                        checked={payment.reconciled}
                        disabled={saving.has(payment.id)}
                        onCheckedChange={() =>
                          handleReconcileToggle(payment.id, payment.reconciled)
                        }
                        aria-label={`Mark payment ${payment.invoiceNumber} as ${payment.reconciled ? "unreconciled" : "reconciled"}`}
                      />
                    </td>
                    <td className="px-4 py-3 text-muted-foreground">
                      {payment.externalProvider || "Manual"}
                    </td>
                  </tr>
                ))
              )}
            </tbody>
          </table>
        </div>

        {/* Pagination */}
        {!loading && filtered.length > PAGE_SIZE && (
          <div className="flex items-center justify-between px-4 py-3 border-t">
            <p className="text-sm text-muted-foreground">
              Showing {(page - 1) * PAGE_SIZE + 1}–
              {Math.min(page * PAGE_SIZE, filtered.length)} of {filtered.length}{" "}
              payments
            </p>
            <div className="flex gap-2">
              <Button
                variant="outline"
                size="sm"
                disabled={page === 1}
                onClick={() => setPage((p) => Math.max(1, p - 1))}
              >
                Previous
              </Button>
              <Button
                variant="outline"
                size="sm"
                disabled={page >= totalPages}
                onClick={() => setPage((p) => Math.min(totalPages, p + 1))}
              >
                Next
              </Button>
            </div>
          </div>
        )}
      </Card>
    </div>
  );
}
