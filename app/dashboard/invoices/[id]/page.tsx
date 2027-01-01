"use client";

import { useState, useEffect, useCallback, useRef } from "react";
import { useRouter } from "next/navigation";
import { useSession } from "next-auth/react";
import Link from "next/link";
import {
  ArrowLeft,
  FileText,
  Download,
  Mail,
  DollarSign,
  Edit,
  Trash2,
  CheckCircle,
  Clock,
  AlertCircle,
  Calendar,
  User,
  CreditCard,
  RefreshCw,
  ExternalLink,
  AlertTriangle,
  X,
} from "lucide-react";
import toast from "react-hot-toast";
import {
  getEffectiveStatus,
  getStatusConfig,
  isDraft,
  isCancelled,
  isOutstanding,
  type InvoiceStatus,
} from "@/lib/invoice-status";
import { useOrganizationGst } from "@/hooks/use-organization-gst";
import { getVariationAmountDisplay } from "@/lib/invoices/variation-amount";
import { formatDate } from "@/lib/formatters";
import { dayIn } from "@/lib/locale/zoned-day";
import { readAllPages } from "@/lib/client/read-all-pages";
import { writtenDay } from "@/lib/invoices/written-day";
import {
  parseApiError,
  type ParsedApiError,
} from "@/lib/client/parse-api-error";
import { DetailLoadErrorPanel } from "@/components/dashboard/DetailLoadErrorPanel";
import { apiErrorMessage } from "@/lib/api-error-message";
import { shownDiscountCents } from "@/lib/invoices/calc";
import { deleteInvoiceUrl } from "@/lib/invoices/delete-invoice-url";
import {
  EMAIL_NOT_CONFIRMED,
  lastEmailUnconfirmed,
} from "@/lib/invoices/email-not-confirmed";
import {
  choosePaymentIntent,
  clearPaymentIntent,
  settlePaymentIntents,
} from "@/lib/invoices/payment-intent";
import { AddonOffer } from "@/components/addons/AddonOffer";
import { PAYMENTS_SKU } from "@/lib/billing/payments-addon";

interface LineItem {
  id: string;
  description: string;
  category?: string;
  quantity: number;
  unitPrice: number;
  subtotal: number;
  gstRate: number;
  gstAmount: number;
  total: number;
}

interface Payment {
  id: string;
  amount: number;
  paymentMethod: string;
  paymentDate: string;
  reference?: string;
  notes?: string;
}

interface AuditLog {
  id: string;
  action: string;
  description: string;
  createdAt: string;
  user?: {
    name: string;
    email: string;
  };
}

interface VariationInvoice {
  id: string;
  invoiceNumber: string;
  status: string;
  invoiceDate: string;
  dueDate: string;
  totalIncGST: number;
  currency?: string | null;
  amountDue: number;
}

interface Invoice {
  updatedAt?: string;
  id: string;
  invoiceNumber: string;
  status: string;
  invoiceDate: string;
  dueDate: string;
  paidDate?: string;
  sentDate?: string;
  viewedDate?: string | null;

  customerName: string;
  customerEmail: string;
  customerPhone?: string;
  customerAddress?: string;
  customerABN?: string;

  subtotalExGST: number;
  gstAmount: number;
  totalIncGST: number;
  amountPaid: number;
  amountDue: number;
  /** Credit taken off the balance. It is not a payment. */
  creditedCents?: number;

  discountAmount?: number;
  discountPercentage?: number;
  shippingAmount?: number;

  notes?: string;
  terms?: string;
  footer?: string;

  // External sync fields
  externalInvoiceId?: string;
  externalSyncProvider?: string;
  externalSyncStatus?: string;
  externalSyncedAt?: string;
  externalSyncError?: string;

  lineItems: LineItem[];
  payments: Payment[];
  emails?: { emailType: string; sentAt: string; resendEmailId: string | null }[];
  auditLogs: AuditLog[];

  // P1-MNY-01: computed by GET /api/invoices/[id] (flag, workspace, PAYMENTS
  // add-on, connected Stripe account with charges enabled).
  onlinePayment?: { available: boolean; reason?: string };

  contact?: {
    id: string;
    fullName: string;
  };
  company?: {
    id: string;
    name: string;
  };
  report?: {
    id: string;
    title: string;
  };
}

export default function InvoiceDetailPage({
  params,
}: {
  params: Promise<{ id: string }>;
}) {
  const router = useRouter();
  const userId = useSession().data?.user?.id;
  const [invoice, setInvoice] = useState<Invoice | null>(null);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<ParsedApiError | null>(null);
  const [invoiceId, setInvoiceId] = useState<string | null>(null);
  const [showRecordPayment, setShowRecordPayment] = useState(false);
  const [paymentAmount, setPaymentAmount] = useState("");
  const [paymentMethod, setPaymentMethod] = useState("BANK_TRANSFER");
  const [paymentReference, setPaymentReference] = useState("");
  const [paymentDay, setPaymentDay] = useState("");
  const { today: usualToday, ready: gstReady, failed: gstFailed } = useOrganizationGst();
  // It comes with the invoice, so it doesn't hang on another answer.
  const [timeZone, setTimeZone] = useState<string>();
  const dayKnown = timeZone !== undefined || (gstReady && !gstFailed);
  const today = useCallback(
    () => (timeZone ? dayIn(new Date(), timeZone) : usualToday()),
    [timeZone, usualToday],
  );
  // The day is the business's own, and the person's once they have set it.
  const dayTyped = useRef(false);
  const [paymentNotes, setPaymentNotes] = useState("");
  const [recordingPayment, setRecordingPayment] = useState(false);
  const [creatingCheckout, setCreatingCheckout] = useState(false);
  const [connectingStripe, setConnectingStripe] = useState(false);
  const [syncing, setSyncing] = useState(false);
  const [showSyncMenu, setShowSyncMenu] = useState(false);
  const [generatingPdf, setGeneratingPdf] = useState(false);
  const [showDeleteDialog, setShowDeleteDialog] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const [variations, setVariations] = useState<VariationInvoice[]>([]);
  const [loadingVariations, setLoadingVariations] = useState(false);
  const [variationsFailed, setVariationsFailed] = useState(false);
  // One send, however often it is tried, until its answer arrives.
  const sendKey = useRef<{ key: string; version?: string } | null>(null);

  useEffect(() => {
    const getParams = async () => {
      const resolvedParams = await params;
      setInvoiceId(resolvedParams.id);
    };
    getParams();
  }, [params]);

  // Only the newest load is shown: a slow one from before a change is not.
  const newestLoad = useRef(0);

  useEffect(() => {
    if (!invoiceId) return;
    void fetchInvoice();
    // eslint-disable-next-line react-hooks/exhaustive-deps -- refetch when id changes only
  }, [invoiceId]);

  useEffect(() => {
    if (!invoiceId || !userId) return;
    void sayWhatWasRecorded();
    // eslint-disable-next-line react-hooks/exhaustive-deps -- once for each person and invoice
  }, [invoiceId, userId]);

  const fetchVariations = useCallback(async () => {
    if (!invoiceId) return;
    setLoadingVariations(true);
    setVariationsFailed(false);
    try {
      const pages = await readAllPages<{ variations: VariationInvoice[]; next?: string | null }>(
        `/api/invoices/${invoiceId}/variations`,
        (body): body is { variations: VariationInvoice[] } => Array.isArray(body?.variations),
        "The variations could not be loaded",
      );
      setVariations(pages?.flatMap((page) => page.variations) ?? []);
    } catch (error) {
      console.error("Failed to fetch variations:", error);
      setVariationsFailed(true);
    } finally {
      setLoadingVariations(false);
    }
  }, [invoiceId]);

  useEffect(() => {
    void fetchVariations();
  }, [fetchVariations]);

  const fetchInvoice = async () => {
    if (!invoiceId) return;
    const load = ++newestLoad.current;
    const isNewest = () => load === newestLoad.current;

    try {
      setLoading(true);
      setLoadError(null);
      const response = await fetch(`/api/invoices/${invoiceId}`);
      if (response.ok) {
        const data = await response.json();
        if (isNewest()) {
          setInvoice(data.invoice);
          setTimeZone(data.timeZone);
        }
      } else {
        const problem = await parseApiError(response);
        if (!isNewest()) return;
        setInvoice(null);
        setLoadError(problem);
      }
    } catch (error) {
      if (!isNewest()) return;
      setInvoice(null);
      setLoadError({
        code: "NETWORK",
        message: "Could not reach the server. Check your connection and retry.",
        status: 0,
      });
      console.error("Failed to fetch invoice:", error);
    } finally {
      if (isNewest()) setLoading(false);
    }
  };

  const typedPayment = {
    amount: Math.round(parseFloat(paymentAmount) * 100), // Convert to cents
    paymentMethod,
    reference: paymentReference || null,
    notes: paymentNotes || null,
    // The day the money came, which can be days before it is written down.
    paymentDate: paymentDay,
  };
  // As it is now, for an answer that comes back later.
  const typedNow = useRef("");
  typedNow.current = JSON.stringify(typedPayment);
  // Counts what is typed: the same amount typed again is another payment.
  const typing = useRef(0);

  const clearPaymentForm = () => {
    setPaymentAmount("");
    setPaymentReference("");
    setPaymentNotes("");
    dayTyped.current = false;
    setPaymentDay(usualDay());
  };

  /** Today where the business is. Blank when that isn't known: it has to be said. */
  const usualDay = () => (dayKnown ? today() : "");

  // A payment left on the form keeps its day. Without one, it is the day it is
  // now, not the day the page was opened.
  const openPaymentForm = () => {
    const nothingTyped = !paymentAmount && !paymentReference && !paymentNotes;
    if (nothingTyped) dayTyped.current = false;
    if (nothingTyped || (!dayTyped.current && !paymentDay)) setPaymentDay(usualDay());
    setShowRecordPayment(true);
  };

  useEffect(() => {
    if (showRecordPayment && !dayTyped.current && !paymentDay) setPaymentDay(usualDay());
    // eslint-disable-next-line react-hooks/exhaustive-deps -- once the business's day is known
  }, [dayKnown]);

  /**
   * Tells the person about a payment whose answer never came and which was
   * recorded after all. True when there was one, so it is on the invoice now.
   */
  const sayWhatWasRecorded = async () => {
    if (!invoiceId || !userId) return false;
    const typedAt = typing.current;
    const recorded = await settlePaymentIntents({ userId, invoiceId });
    if (recorded.length === 0) return false;
    // Left on the form, the payment that was recorded is one press from being
    // recorded again. Another one being typed stays, also when it is the same.
    if (typing.current === typedAt && recorded.some(({ details }) => details === typedNow.current)) {
      clearPaymentForm();
    }
    const amounts = recorded.map(
      ({ details }) => `$${(JSON.parse(details).amount / 100).toFixed(2)}`,
    );
    toast.success(
      `Your earlier payment of ${amounts.join(" and ")} was recorded. If you have another one to record, add it now.`,
    );
    await fetchInvoice();
    return true;
  };

  const handleSendInvoice = async () => {
    if (!invoiceId || !invoice) return;

    try {
      // Another version on the screen is another send.
      const version = invoice.updatedAt;
      if (sendKey.current?.version !== version) sendKey.current = null;
      sendKey.current ??= { key: `invoice-send:${crypto.randomUUID()}`, version };
      const response = await fetch(`/api/invoices/${invoiceId}/send`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "Idempotency-Key": sendKey.current.key,
        },
        body: JSON.stringify({ expectedUpdatedAt: version }),
      });
      const answer = await response.json().catch(() => null);
      if (response.ok && typeof answer?.confirmed !== "boolean") {
        // Cut off: it may have gone. The key and the page stay as they are, so
        // pressing Send again asks about this one and never sends another.
        toast.error(
          "We could not confirm the invoice was sent. Press Send again to check: it will not go twice.",
        );
        return;
      }
      if (response.status < 500 && response.status !== 409) {
        sendKey.current = null;
      }

      if (response.ok) {
        if (answer.confirmed) toast.success("Invoice sent successfully");
        else toast.error(EMAIL_NOT_CONFIRMED);
        fetchInvoice();
      } else {
        const error = answer ?? {};
        const message =
          (typeof error.error === "string" && error.error) ||
          error.error?.message ||
          error.message ||
          "Failed to send invoice";
        toast.error(message);
        // Show what changed before it can be sent again.
        if (response.status === 409) fetchInvoice();
      }
    } catch (error) {
      console.error("Failed to send invoice:", error);
      toast.error("An error occurred while sending the invoice");
    }
  };

  const handlePayOnline = async () => {
    if (!invoiceId) return;

    try {
      setCreatingCheckout(true);
      const response = await fetch(`/api/invoices/${invoiceId}/checkout`, {
        method: "POST",
      });

      if (response.ok) {
        const data = await response.json();
        // Redirect to Stripe Checkout
        window.location.href = data.url;
      } else {
        const error = await response.json().catch(() => ({}));
        toast.error(
          error.error?.message ||
            error.message ||
            "Failed to create checkout session",
        );
        setCreatingCheckout(false);
      }
    } catch (error) {
      console.error("Failed to create checkout:", error);
      toast.error("An error occurred while creating the checkout session");
      setCreatingCheckout(false);
    }
  };

  // P1-MNY-01: Stripe-hosted onboarding for the firm's own Stripe account.
  const handleConnectStripe = async () => {
    try {
      setConnectingStripe(true);
      const response = await fetch("/api/billing/connect/onboard", {
        method: "POST",
      });
      const data = await response.json().catch(() => ({}));
      if (response.ok && data.url) {
        window.location.href = data.url;
        return;
      }
      toast.error(
        data.error?.message ||
          (typeof data.error === "string" ? data.error : null) ||
          "Could not start Stripe setup",
      );
    } catch (error) {
      console.error("Failed to start Stripe Connect onboarding:", error);
      toast.error("An error occurred while starting Stripe setup");
    }
    setConnectingStripe(false);
  };

  const handleRecordPayment = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!invoiceId || !invoice || !userId) return;
    const on = { userId, invoiceId };

    const amount = parseFloat(paymentAmount);
    if (isNaN(amount) || amount <= 0) {
      toast.error("Please enter a valid amount");
      return;
    }

    const typed = typedPayment;
    const typedAt = typing.current;

    try {
      setRecordingPayment(true);
      // An earlier try that was recorded is said first, so this one is only
      // sent by someone who has seen it.
      if (await sayWhatWasRecorded()) return;
      const chosen = await choosePaymentIntent(on, typed, invoice.amountDue);
      if ("refused" in chosen) {
        if (chosen.refused === "check-last-try") fetchInvoice();
        toast.error(
          {
            "over-balance": "Payment amount exceeds amount due",
            "check-last-try":
              "Your last try may already have been recorded. Check the payments on this invoice, then try again if it is not there.",
            "not-kept":
              "This was not sent. This browser is not letting RestoreAssist keep a note of the payment, so it could be recorded twice. If you tried it before, check the payments on this invoice first. Then allow site data for RestoreAssist, or use another browser.",
          }[chosen.refused],
        );
        return;
      }
      const { intent } = chosen;

      const response = await fetch(`/api/invoices/${invoiceId}/payments`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "Idempotency-Key": intent.key,
        },
        body: intent.body,
      });
      const answer = await response.json().catch(() => null);
      // Recorded, or refused after looking for this very payment. Any other
      // answer says nothing about an earlier try: being signed out, a page in
      // place of an answer, or one that was cut off.
      const recorded = response.ok && Boolean(answer?.payment?.id);
      if (recorded || (response.status === 400 && answer)) {
        clearPaymentIntent(on, intent.key);
      }

      if (response.ok && !recorded) {
        toast.error(
          "We could not confirm the payment was recorded. Check the payments on this invoice, then try again if it is not there.",
        );
        fetchInvoice();
      } else if (recorded) {
        toast.success(
          response.headers.get("Idempotent-Replayed")
            ? "That payment was already recorded. It has not been added again. If this is another one, record it again."
            : "Payment recorded successfully",
        );
        // Another one may have been typed while this was being saved.
        if (typing.current === typedAt) {
          setShowRecordPayment(false);
          clearPaymentForm();
        }
        fetchInvoice();
      } else {
        toast.error(apiErrorMessage(answer) || "Failed to record payment");
        fetchInvoice();
      }
    } catch (error) {
      console.error("Failed to record payment:", error);
      toast.error("An error occurred while recording the payment");
    } finally {
      setRecordingPayment(false);
    }
  };

  const handleSyncToAccounting = async (provider: string) => {
    if (!invoiceId) return;

    try {
      setSyncing(true);
      setShowSyncMenu(false);

      const response = await fetch(`/api/invoices/${invoiceId}/sync`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ provider: provider.toLowerCase() }),
      });

      if (response.ok) {
        // An answer that was cut off may have had something to say.
        const answer = await response.json().catch(() => null);
        if (answer?.success !== true) {
          toast.error(
            `We could not confirm how the sync went. Check the invoice here and in ${provider}.`,
          );
        } else if (answer.warning) toast(answer.warning, { duration: 15_000 });
        else toast.success(`Invoice synced successfully to ${provider}`);
      } else {
        const error = await response.json().catch(() => null);
        toast.error(apiErrorMessage(error) || `Failed to sync to ${provider}`);
      }
      // Either way the invoice now says how it went.
      fetchInvoice();
    } catch (error) {
      console.error("Failed to sync invoice:", error);
      toast.error("An error occurred while syncing the invoice");
    } finally {
      setSyncing(false);
    }
  };

  const handleDelete = async () => {
    if (!invoiceId || !invoice) return;

    setDeleting(true);
    try {
      const response = await fetch(deleteInvoiceUrl(invoice), { method: "DELETE" });

      if (response.ok) {
        setShowDeleteDialog(false);
        toast.success("Invoice deleted successfully");
        router.push("/dashboard/invoices");
      } else {
        const error = await response.json().catch(() => null);
        toast.error(apiErrorMessage(error) || "Failed to delete invoice");
        // Show what changed before it can be deleted.
        if (response.status === 409) {
          setShowDeleteDialog(false);
          fetchInvoice();
        }
      }
    } catch (error) {
      console.error("Failed to delete invoice:", error);
      toast.error("An error occurred while deleting the invoice");
    } finally {
      setDeleting(false);
    }
  };

  const downloadPDF = async () => {
    if (!invoiceId) return;
    setGeneratingPdf(true);
    try {
      const res = await fetch(`/api/invoices/${invoiceId}/pdf`);
      if (!res.ok) {
        const err = await res.json().catch(() => ({}));
        throw new Error(apiErrorMessage(err) || `Failed to generate PDF (${res.status})`);
      }
      const blob = await res.blob();
      const url = URL.createObjectURL(blob);
      const win = window.open(url, "_blank", "noopener,noreferrer");
      if (win) {
        win.focus();
        toast.success("PDF opened in new tab. Use Ctrl+P (or Cmd+P) to print.");
        // Revoke URL after a delay so the new window can load the PDF
        setTimeout(() => URL.revokeObjectURL(url), 60000);
      } else {
        // Popup blocked: trigger download instead
        const a = document.createElement("a");
        a.href = url;
        a.download = `invoice-${invoice?.invoiceNumber ?? invoiceId}.pdf`;
        a.click();
        URL.revokeObjectURL(url);
        toast.success(
          "PDF downloaded. Open the file to view or print (Ctrl+P).",
        );
      }
    } catch (e: any) {
      console.error("PDF generation error:", e);
      toast.error(e?.message || "Failed to generate PDF. Please try again.");
    } finally {
      setGeneratingPdf(false);
    }
  };

  if (loading) {
    return (
      <div className="flex items-center justify-center min-h-screen">
        <div className="animate-spin rounded-full h-8 w-8 border-b-2 border-brand-harbour-500"></div>
      </div>
    );
  }

  if (!invoice) {
    return (
      <DetailLoadErrorPanel
        resourceLabel="invoice"
        error={loadError}
        backHref="/dashboard/invoices"
        backLabel="Back to invoices"
        onRetry={() => void fetchInvoice()}
      />
    );
  }

  const effectiveStatus = getEffectiveStatus({
    status: invoice.status,
    dueDate: invoice.dueDate,
    amountDue: invoice.amountDue,
  }, today());
  const statusConfig = getStatusConfig(effectiveStatus);

  const statusIcons: Record<
    InvoiceStatus,
    React.ComponentType<{ className?: string }>
  > = {
    DRAFT: Clock,
    SENT: Mail,
    VIEWED: FileText,
    PARTIALLY_PAID: DollarSign,
    PAID: CheckCircle,
    OVERDUE: AlertCircle,
    CANCELLED: Clock,
    WRITTEN_OFF: AlertTriangle,
    REFUNDED: RefreshCw,
  };
  const StatusIcon = statusIcons[effectiveStatus] ?? FileText;

  const getStatusBadge = () => (
    <div
      className={`flex items-center gap-2 px-3 py-1.5 rounded-lg ${statusConfig.badgeClass}`}
      title={statusConfig.description}
    >
      <StatusIcon className="h-4 w-4" />
      <span className="text-sm font-medium">{statusConfig.label}</span>
    </div>
  );

  const draft = isDraft(invoice.status);
  const cancelled = isCancelled(invoice.status);
  const canEdit = draft;
  const canDelete = draft || cancelled;
  const canSend = draft;
  const canRecordPayment =
    isOutstanding(invoice.status) && invoice.amountDue > 0;

  return (
    <div className="space-y-6 pb-12">
      {/* Header */}
      <div className="flex items-center justify-between">
        <div className="flex items-center gap-4">
          <button
            onClick={() => router.push("/dashboard/invoices")}
            className="p-2 hover:bg-brand-cream dark:hover:bg-slate-700 rounded-lg transition-colors"
          >
            <ArrowLeft className="h-5 w-5" />
          </button>
          <div>
            <h1 className="text-2xl font-bold text-slate-900 dark:text-white">
              Invoice {invoice.invoiceNumber}
            </h1>
            <p className="text-slate-600 dark:text-slate-400">
              Created {formatDate(writtenDay(invoice.invoiceDate))}
            </p>
          </div>
        </div>
        <div className="flex items-center gap-2">
          {canSend && (
            <button
              onClick={handleSendInvoice}
              className="flex items-center gap-2 px-4 py-2 bg-blue-500 hover:bg-blue-600 text-white rounded-lg transition-colors"
            >
              <Mail className="h-4 w-4" />
              <span>Send Invoice</span>
            </button>
          )}
          {canRecordPayment && (
            <>
              {/* P1-MNY-01: shown only when the server says card payment goes to
                  this firm's own connected Stripe account. */}
              {invoice.onlinePayment?.available === true && (
                <button
                  onClick={handlePayOnline}
                  disabled={creatingCheckout}
                  className="flex items-center gap-2 px-4 py-2 bg-purple-500 hover:bg-purple-600 text-white rounded-lg transition-colors disabled:opacity-50"
                >
                  <CreditCard className="h-4 w-4" />
                  <span>{creatingCheckout ? "Loading..." : "Pay Online"}</span>
                </button>
              )}
              {(invoice.onlinePayment?.reason === "NOT_CONNECTED" ||
                invoice.onlinePayment?.reason === "CHARGES_DISABLED") && (
                <button
                  onClick={handleConnectStripe}
                  disabled={connectingStripe}
                  className="flex items-center gap-2 px-4 py-2 border border-purple-500 text-purple-600 dark:text-purple-300 hover:bg-purple-50 dark:hover:bg-purple-950 rounded-lg transition-colors disabled:opacity-50"
                >
                  <CreditCard className="h-4 w-4" />
                  <span>
                    {connectingStripe
                      ? "Loading..."
                      : invoice.onlinePayment.reason === "NOT_CONNECTED"
                        ? "Set up card payments"
                        : "Finish Stripe setup"}
                  </span>
                </button>
              )}
              <button
                onClick={openPaymentForm}
                className="flex items-center gap-2 px-4 py-2 bg-emerald-500 hover:bg-emerald-600 text-white rounded-lg transition-colors"
              >
                <DollarSign className="h-4 w-4" />
                <span>Record Payment</span>
              </button>
            </>
          )}
          {!draft && (
            <div className="relative">
              <button
                onClick={() => setShowSyncMenu(!showSyncMenu)}
                disabled={syncing}
                className="flex items-center gap-2 px-4 py-2 bg-brand-harbour-500 hover:bg-brand-harbour-600 text-white rounded-lg transition-colors disabled:opacity-50"
              >
                <RefreshCw
                  className={`h-4 w-4 ${syncing ? "animate-spin" : ""}`}
                />
                <span>{syncing ? "Syncing..." : "Sync to Accounting"}</span>
              </button>
              {showSyncMenu && !syncing && (
                <div className="absolute right-0 mt-2 w-48 bg-white dark:bg-slate-800 border border-slate-200 dark:border-slate-700 rounded-lg shadow-lg z-10">
                  <div className="py-1">
                    <button
                      onClick={() => handleSyncToAccounting("xero")}
                      className="w-full px-4 py-2 text-left text-sm text-slate-900 dark:text-white hover:bg-slate-100 dark:hover:bg-slate-700 transition-colors"
                    >
                      Sync to Xero
                    </button>
                    <button
                      onClick={() => handleSyncToAccounting("quickbooks")}
                      className="w-full px-4 py-2 text-left text-sm text-slate-900 dark:text-white hover:bg-slate-100 dark:hover:bg-slate-700 transition-colors"
                    >
                      Sync to QuickBooks
                    </button>
                    <button
                      onClick={() => handleSyncToAccounting("myob")}
                      className="w-full px-4 py-2 text-left text-sm text-slate-900 dark:text-white hover:bg-slate-100 dark:hover:bg-slate-700 transition-colors"
                    >
                      Sync to MYOB
                    </button>
                  </div>
                </div>
              )}
            </div>
          )}
          <button
            onClick={downloadPDF}
            disabled={generatingPdf}
            className="flex items-center gap-2 px-4 py-2 bg-slate-600 hover:bg-brand-cream dark:hover:bg-slate-700 text-white rounded-lg transition-colors disabled:opacity-60 disabled:cursor-not-allowed"
          >
            {generatingPdf ? (
              <span className="inline-block h-4 w-4 border-2 border-brand-mist dark:border-white/30 border-t-white rounded-full animate-spin" />
            ) : (
              <Download className="h-4 w-4" />
            )}
            <span>{generatingPdf ? "Generating PDF..." : "Download PDF"}</span>
          </button>
          {/* RA-8081: the credit-note form lists only SENT and PAID invoices
              and does not read a preselected invoice, so this is a plain link
              shown only where the invoice will appear in that list. */}
          {(invoice.status === "SENT" || invoice.status === "PAID") && (
            <Link
              href="/dashboard/invoices/credit-notes/new"
              className="flex items-center gap-2 px-4 py-2 border border-slate-300 dark:border-slate-600 text-slate-700 dark:text-slate-200 hover:bg-slate-100 dark:hover:bg-slate-700 rounded-lg transition-colors"
            >
              Issue credit note
            </Link>
          )}
          {canEdit && (
            <button
              onClick={() =>
                router.push(`/dashboard/invoices/${invoice.id}/edit`)
              }
              className="flex items-center gap-2 px-4 py-2 bg-brand-harbour-500 hover:bg-brand-harbour-600 text-white rounded-lg transition-colors"
            >
              <Edit className="h-4 w-4" />
              <span>Edit</span>
            </button>
          )}
          {canDelete && (
            <button
              onClick={() => setShowDeleteDialog(true)}
              className="p-2 hover:bg-red-500/10 text-red-600 dark:text-red-400 rounded-lg transition-colors"
              title="Delete invoice"
            >
              <Trash2 className="h-5 w-5" />
            </button>
          )}
        </div>
      </div>

      {/* RA-8667: the Payments Collection pack, offered next to an invoice that
          is out with the client. The offer reads the server's verdict for the
          pack (AddonOffer) and shows nothing when there is nothing to offer. */}
      {!draft && !cancelled && <AddonOffer sku={PAYMENTS_SKU} />}

      {/* Status Badge */}
      <div className="flex items-center gap-4 flex-wrap">
        {getStatusBadge()}
        {invoice.sentDate && (
          <div className="flex items-center gap-2 text-sm text-slate-600 dark:text-slate-400">
            <Mail className="h-4 w-4" />
            <span>
              Sent{" "}
              {formatDate(
                timeZone
                  ? writtenDay(`${dayIn(new Date(invoice.sentDate), timeZone)}T00:00:00Z`)
                  : invoice.sentDate,
              )}
            </span>
          </div>
        )}
        {invoice.paidDate && (
          <div className="flex items-center gap-2 text-sm text-success">
            <CheckCircle className="h-4 w-4" />
            <span>Paid {formatDate(writtenDay(invoice.paidDate))}</span>
          </div>
        )}
        {/* External Sync Status */}
        {invoice.externalSyncStatus === "SYNCED" &&
          invoice.externalSyncProvider && (
            <div className="flex items-center gap-2 px-3 py-1.5 rounded-lg bg-brand-harbour-500/10 text-brand-harbour-600 dark:text-brand-harbour-400">
              <CheckCircle className="h-4 w-4" />
              <span className="text-sm font-medium">
                Synced to{" "}
                {invoice.externalSyncProvider.charAt(0).toUpperCase() +
                  invoice.externalSyncProvider.slice(1)}
              </span>
              {invoice.externalInvoiceId && (
                <ExternalLink className="h-3 w-3" />
              )}
            </div>
          )}
        {invoice.externalSyncStatus === "PENDING" && (
          <div className="flex items-center gap-2 px-3 py-1.5 rounded-lg bg-amber-500/10 text-amber-600 dark:text-amber-400">
            <RefreshCw className="h-4 w-4 animate-spin" />
            <span className="text-sm font-medium">Syncing...</span>
          </div>
        )}
        {invoice.externalSyncStatus === "FAILED" && (
          <div className="flex items-center gap-2 px-3 py-1.5 rounded-lg bg-red-500/10 text-red-600 dark:text-red-400">
            <AlertTriangle className="h-4 w-4" />
            <span className="text-sm font-medium">Sync Failed</span>
          </div>
        )}
      </div>

      {lastEmailUnconfirmed(invoice) && (
        <div
          role="status"
          className="flex flex-wrap items-center gap-3 rounded-lg border border-amber-300 bg-amber-50 px-4 py-3 text-sm text-amber-900 dark:border-amber-800/60 dark:bg-amber-950/30 dark:text-amber-200"
        >
          <AlertTriangle className="h-4 w-4" aria-hidden />
          <span className="flex-1">{EMAIL_NOT_CONFIRMED}</span>
          {invoice.status === "SENT" && (
            <button
              type="button"
              onClick={handleSendInvoice}
              className="min-h-11 rounded-lg border border-amber-400 px-4 font-medium"
            >
              Send it again
            </button>
          )}
        </div>
      )}

      {/* Sync Error Display */}
      {invoice.externalSyncStatus === "FAILED" && invoice.externalSyncError && (
        <div className="bg-red-500/10 border border-red-500/20 rounded-lg p-4">
          <div className="flex items-start gap-3">
            <AlertTriangle className="h-5 w-5 text-destructive flex-shrink-0 mt-0.5" />
            <div>
              <h3 className="font-medium text-destructive mb-1">
                Sync Error
              </h3>
              <p className="text-sm text-destructive/80">
                {invoice.externalSyncError}
              </p>
            </div>
          </div>
        </div>
      )}

      <div className="grid grid-cols-1 lg:grid-cols-3 gap-6">
        {/* Main Content */}
        <div className="lg:col-span-2 space-y-6">
          {/* Customer Information */}
          <div className="bg-white dark:bg-slate-800 rounded-lg border border-slate-200 dark:border-slate-700 p-6">
            <h2 className="text-lg font-semibold text-slate-900 dark:text-white mb-4">
              Customer Information
            </h2>
            <div className="space-y-3">
              <div className="flex items-start gap-3">
                <User className="h-5 w-5 text-slate-600 dark:text-slate-400 mt-0.5" />
                <div>
                  <div className="font-medium text-slate-900 dark:text-white">
                    {invoice.customerName}
                  </div>
                </div>
              </div>
              <div className="flex items-center gap-3">
                <Mail className="h-5 w-5 text-slate-600 dark:text-slate-400" />
                <a
                  href={`mailto:${invoice.customerEmail}`}
                  className="text-brand-harbour-500 hover:text-brand-harbour-600 transition-colors"
                >
                  {invoice.customerEmail}
                </a>
              </div>
              {invoice.customerPhone && (
                <div className="flex items-center gap-3">
                  <FileText className="h-5 w-5 text-slate-600 dark:text-slate-400" />
                  <span className="text-slate-900 dark:text-white">
                    {invoice.customerPhone}
                  </span>
                </div>
              )}
              {invoice.customerAddress && (
                <div className="text-sm text-slate-600 dark:text-slate-400 ml-8">
                  {invoice.customerAddress}
                </div>
              )}
              {invoice.customerABN && (
                <div className="text-sm text-slate-600 dark:text-slate-400 ml-8">
                  ABN: {invoice.customerABN}
                </div>
              )}
            </div>
          </div>

          {/* Line Items */}
          <div className="bg-white dark:bg-slate-800 rounded-lg border border-slate-200 dark:border-slate-700 overflow-hidden">
            <div className="p-6 border-b border-slate-200 dark:border-slate-700">
              <h2 className="text-lg font-semibold text-slate-900 dark:text-white">
                Line Items
              </h2>
            </div>
            <div className="overflow-x-auto">
              <table className="w-full">
                <thead className="bg-slate-50 dark:bg-slate-700/50">
                  <tr>
                    <th className="px-6 py-3 text-left text-xs font-medium text-slate-500 dark:text-slate-400 uppercase">
                      Description
                    </th>
                    <th className="px-6 py-3 text-right text-xs font-medium text-slate-500 dark:text-slate-400 uppercase">
                      Qty
                    </th>
                    <th className="px-6 py-3 text-right text-xs font-medium text-slate-500 dark:text-slate-400 uppercase">
                      Unit Price
                    </th>
                    <th className="px-6 py-3 text-right text-xs font-medium text-slate-500 dark:text-slate-400 uppercase">
                      Ex GST
                    </th>
                    <th className="hidden sm:table-cell px-6 py-3 text-right text-xs font-medium text-slate-500 dark:text-slate-400 uppercase">
                      GST
                    </th>
                    <th className="px-6 py-3 text-right text-xs font-medium text-slate-500 dark:text-slate-400 uppercase">
                      Inc GST
                    </th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-200 dark:divide-slate-700">
                  {invoice.lineItems.map((item) => (
                    <tr key={item.id}>
                      <td className="px-6 py-4">
                        <div className="text-sm font-medium text-slate-900 dark:text-white">
                          {item.description}
                        </div>
                        {item.category && (
                          <div className="text-xs text-slate-500 dark:text-slate-400">
                            {item.category}
                          </div>
                        )}
                      </td>
                      <td className="px-6 py-4 text-right text-sm text-slate-900 dark:text-white">
                        {item.quantity}
                      </td>
                      <td className="px-6 py-4 text-right text-sm text-slate-900 dark:text-white">
                        ${(item.unitPrice / 100).toFixed(2)}
                      </td>
                      {/* RA-7896: the stored line ex GST and inc GST. */}
                      <td className="px-6 py-4 text-right text-sm text-slate-900 dark:text-white">
                        ${(item.subtotal / 100).toFixed(2)}
                      </td>
                      <td className="hidden sm:table-cell px-6 py-4 text-right text-sm text-slate-600 dark:text-slate-400">
                        ${(item.gstAmount / 100).toFixed(2)}
                      </td>
                      <td className="px-6 py-4 text-right text-sm font-medium text-slate-900 dark:text-white">
                        ${(item.total / 100).toFixed(2)}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>

            {/* Financial Summary */}
            <div className="p-6 bg-slate-50 dark:bg-slate-700/30 border-t border-slate-200 dark:border-slate-700">
              <div className="max-w-sm ml-auto space-y-2">
                {/*
                  invoice.subtotalExGST already includes shippingAmount (see
                  app/api/invoices/route.ts: `subtotalExGST += shippingAmount`).
                  The separate Shipping line below would otherwise double-show
                  shipping to the viewer. Subtract it here so the displayed
                  breakdown (subtotal + shipping + GST) sums to the unchanged
                  Total. Persisted figures are not touched.
                */}
                <div className="flex justify-between text-sm">
                  <span className="text-slate-600 dark:text-slate-400">
                    Subtotal (Ex GST)
                  </span>
                  <span className="font-medium text-slate-900 dark:text-white">
                    $
                    {(
                      (invoice.subtotalExGST -
                        (invoice.shippingAmount ?? 0) +
                        shownDiscountCents(invoice)) /
                      100
                    ).toFixed(2)}
                  </span>
                </div>
                {shownDiscountCents(invoice) > 0 && (
                  <div className="flex justify-between text-sm text-success">
                    <span>Discount</span>
                    <span>-${(shownDiscountCents(invoice) / 100).toFixed(2)}</span>
                  </div>
                )}
                {(invoice.shippingAmount ?? 0) > 0 && (
                  <div className="flex justify-between text-sm">
                    <span className="text-slate-600 dark:text-slate-400">
                      Shipping
                    </span>
                    <span className="font-medium text-slate-900 dark:text-white">
                      ${((invoice.shippingAmount ?? 0) / 100).toFixed(2)}
                    </span>
                  </div>
                )}
                <div className="flex justify-between text-sm">
                  <span className="text-slate-600 dark:text-slate-400">
                    GST
                  </span>
                  <span className="font-medium text-slate-900 dark:text-white">
                    ${(invoice.gstAmount / 100).toFixed(2)}
                  </span>
                </div>
                <div className="flex justify-between text-lg font-bold pt-2 border-t border-slate-200 dark:border-slate-700">
                  <span className="text-slate-900 dark:text-white">Total</span>
                  <span className="text-slate-900 dark:text-white">
                    ${(invoice.totalIncGST / 100).toFixed(2)}
                  </span>
                </div>
                {invoice.amountPaid > 0 && (
                  <div className="flex justify-between text-sm text-success">
                    <span>Amount Paid</span>
                    <span>-${(invoice.amountPaid / 100).toFixed(2)}</span>
                  </div>
                )}
                {!!invoice.creditedCents && (
                  <div className="flex justify-between text-sm text-success">
                    <span>Credit Applied</span>
                    <span>-${(invoice.creditedCents / 100).toFixed(2)}</span>
                  </div>
                )}
                <div className="flex justify-between text-lg font-bold text-amber-600 dark:text-amber-400">
                  <span>Amount Due</span>
                  <span>${(invoice.amountDue / 100).toFixed(2)}</span>
                </div>
              </div>
            </div>
          </div>

          {/* Payment History */}
          {invoice.payments.length > 0 && (
            <div className="bg-white dark:bg-slate-800 rounded-lg border border-slate-200 dark:border-slate-700 p-6">
              <h2 className="text-lg font-semibold text-slate-900 dark:text-white mb-4">
                Payment History
              </h2>
              <div className="space-y-3">
                {invoice.payments.map((payment) => (
                  <div
                    key={payment.id}
                    className="flex items-center justify-between p-4 bg-slate-50 dark:bg-slate-700/30 rounded-lg"
                  >
                    <div className="flex items-center gap-3">
                      <div className="p-2 bg-emerald-500/10 rounded-lg">
                        <CreditCard className="h-5 w-5 text-success" />
                      </div>
                      <div>
                        <div className="font-medium text-slate-900 dark:text-white">
                          ${(payment.amount / 100).toFixed(2)}
                        </div>
                        <div className="text-sm text-slate-600 dark:text-slate-400">
                          {payment.paymentMethod.replace(/_/g, " ")}
                          {payment.reference && ` • ${payment.reference}`}
                        </div>
                      </div>
                    </div>
                    <div className="text-sm text-slate-600 dark:text-slate-400">
                      {formatDate(writtenDay(payment.paymentDate))}
                    </div>
                  </div>
                ))}
              </div>
            </div>
          )}

          {/* Variations */}
          <div className="bg-white dark:bg-slate-800 rounded-lg border border-slate-200 dark:border-slate-700 p-6">
            <div className="flex items-center gap-3 mb-4">
              <h2 className="text-lg font-semibold text-slate-900 dark:text-white">
                Variations
              </h2>
              {!loadingVariations && !variationsFailed && (
                <span className="inline-flex items-center justify-center px-2 py-0.5 rounded-full text-xs font-medium bg-slate-100 dark:bg-slate-700 text-slate-600 dark:text-slate-300">
                  {variations.length}
                </span>
              )}
              <Link
                href={`/dashboard/invoices/${invoice.id}/variations`}
                className="ml-auto text-sm font-medium text-brand-harbour-500 hover:text-brand-harbour-600 transition-colors"
              >
                Manage variations
              </Link>
            </div>
            {loadingVariations ? (
              <div className="space-y-3">
                {[1, 2].map((n) => (
                  <div
                    key={n}
                    className="h-14 bg-slate-100 dark:bg-slate-700/50 rounded-lg animate-pulse"
                  />
                ))}
              </div>
            ) : variationsFailed ? (
              <div role="alert" className="text-sm text-slate-600 dark:text-slate-300">
                The variations could not be loaded.{" "}
                <button
                  type="button"
                  onClick={() => void fetchVariations()}
                  className="font-medium text-brand-harbour-500 underline"
                >
                  Try again
                </button>
              </div>
            ) : variations.length === 0 ? (
              <p className="text-sm text-slate-500 dark:text-slate-400">
                No variations for this invoice
              </p>
            ) : (
              <div className="space-y-3">
                {variations.map((v) => {
                  const vEffectiveStatus = getEffectiveStatus({
                    status: v.status,
                    dueDate: v.dueDate,
                    amountDue: v.amountDue,
                  }, today());
                  const vStatusConfig = getStatusConfig(vEffectiveStatus);
                  const vAmount = getVariationAmountDisplay(
                    v.totalIncGST,
                    v.currency === "NZD" ? "NZ" : "AU",
                  );
                  return (
                    <div
                      key={v.id}
                      className="flex items-center justify-between p-4 bg-slate-50 dark:bg-slate-700/30 rounded-lg"
                    >
                      <div className="flex items-center gap-4 min-w-0">
                        <div>
                          <a
                            href={`/dashboard/invoices/${v.id}`}
                            className="text-sm font-medium text-brand-harbour-500 hover:text-brand-harbour-600 transition-colors"
                          >
                            {v.invoiceNumber}
                          </a>
                          <div className="text-xs text-slate-500 dark:text-slate-400 mt-0.5">
                            {formatDate(writtenDay(v.invoiceDate))}
                          </div>
                        </div>
                        <div
                          className={`flex items-center gap-1.5 px-2.5 py-1 rounded-md text-xs font-medium ${vStatusConfig.badgeClass}`}
                        >
                          {vStatusConfig.label}
                        </div>
                      </div>
                      <div className="flex items-center gap-4 flex-shrink-0">
                        <span
                          className={`text-sm font-semibold tabular-nums ${
                            vAmount.positive
                              ? "text-success"
                              : "text-destructive"
                          }`}
                        >
                          {vAmount.value}
                        </span>
                        <a
                          href={`/dashboard/invoices/${v.id}`}
                          className="flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium bg-slate-100 dark:bg-slate-700 text-slate-700 dark:text-slate-300 hover:bg-slate-200 dark:hover:bg-slate-600 rounded-lg transition-colors"
                        >
                          <ExternalLink className="h-3 w-3" />
                          View
                        </a>
                      </div>
                    </div>
                  );
                })}
              </div>
            )}
          </div>

          {/* Notes */}
          {(invoice.notes || invoice.terms) && (
            <div className="bg-white dark:bg-slate-800 rounded-lg border border-slate-200 dark:border-slate-700 p-6">
              <h2 className="text-lg font-semibold text-slate-900 dark:text-white mb-4">
                Additional Information
              </h2>
              {invoice.notes && (
                <div className="mb-4">
                  <div className="text-sm font-medium text-slate-600 dark:text-slate-400 mb-1">
                    Notes
                  </div>
                  <div className="text-sm text-slate-900 dark:text-white whitespace-pre-wrap">
                    {invoice.notes}
                  </div>
                </div>
              )}
              {invoice.terms && (
                <div>
                  <div className="text-sm font-medium text-slate-600 dark:text-slate-400 mb-1">
                    Payment Terms
                  </div>
                  <div className="text-sm text-slate-900 dark:text-white whitespace-pre-wrap">
                    {invoice.terms}
                  </div>
                </div>
              )}
            </div>
          )}
        </div>

        {/* Sidebar */}
        <div className="space-y-6">
          {/* Due Date Card */}
          <div className="bg-white dark:bg-slate-800 rounded-lg border border-slate-200 dark:border-slate-700 p-6">
            <h2 className="text-lg font-semibold text-slate-900 dark:text-white mb-4">
              Payment Due
            </h2>
            <div className="flex items-center gap-3 mb-4">
              <Calendar className="h-5 w-5 text-slate-600 dark:text-slate-400" />
              <div>
                <div className="text-sm text-slate-600 dark:text-slate-400">
                  Due Date
                </div>
                <div className="font-medium text-slate-900 dark:text-white">
                  {formatDate(writtenDay(invoice.dueDate))}
                </div>
              </div>
            </div>
            {invoice.report && (
              <div className="pt-4 border-t border-slate-200 dark:border-slate-700">
                <div className="text-sm text-slate-600 dark:text-slate-400 mb-1">
                  Related Report
                </div>
                <button
                  onClick={() =>
                    router.push(`/dashboard/reports/${invoice.report?.id}`)
                  }
                  className="text-sm text-brand-harbour-500 hover:text-brand-harbour-600 transition-colors"
                >
                  {invoice.report.title}
                </button>
              </div>
            )}
          </div>

          {/* Activity Log */}
          {invoice.auditLogs.length > 0 && (
            <div className="bg-white dark:bg-slate-800 rounded-lg border border-slate-200 dark:border-slate-700 p-6">
              <h2 className="text-lg font-semibold text-slate-900 dark:text-white mb-4">
                Activity Log
              </h2>
              <div className="space-y-3">
                {invoice.auditLogs.slice(0, 10).map((log) => (
                  <div key={log.id} className="text-sm">
                    <div className="text-slate-900 dark:text-white">
                      {log.description}
                    </div>
                    <div className="text-xs text-slate-500 dark:text-slate-400">
                      {new Date(log.createdAt).toLocaleString()}
                      {log.user && ` • ${log.user.name}`}
                    </div>
                  </div>
                ))}
              </div>
            </div>
          )}
        </div>
      </div>

      {/* Record Payment Modal */}
      {showRecordPayment && (
        <div className="fixed inset-0 bg-black/50 flex items-center justify-center z-50 p-4">
          <div className="bg-white dark:bg-slate-800 rounded-lg max-w-md w-full p-6">
            <h2 className="text-xl font-semibold text-slate-900 dark:text-white mb-4">
              Record Payment
            </h2>
            <form
              method="post"
              onSubmit={handleRecordPayment}
              onChange={() => (typing.current += 1)}
              className="space-y-4"
            >
              <div>
                <label className="block text-sm font-medium text-slate-700 dark:text-slate-300 mb-1">
                  Amount Due: ${(invoice.amountDue / 100).toFixed(2)}
                </label>
              </div>
              <div>
                <label className="block text-sm font-medium text-slate-700 dark:text-slate-300 mb-1">
                  Payment Amount ($) *
                </label>
                <input
                  type="number"
                  step="0.01"
                  value={paymentAmount}
                  onChange={(e) => setPaymentAmount(e.target.value)}
                  required
                  className="w-full px-3 py-2 bg-white dark:bg-slate-700 border border-slate-300 dark:border-slate-600 rounded-lg text-slate-900 dark:text-white focus:outline-none focus:ring-2 focus:ring-brand-harbour-500"
                />
              </div>
              <div>
                <label
                  htmlFor="payment-day"
                  className="block text-sm font-medium text-slate-700 dark:text-slate-300 mb-1"
                >
                  Date Received *
                </label>
                <input
                  id="payment-day"
                  type="date"
                  value={paymentDay}
                  // A day that isn't known to be the last one must not stop any.
                  max={dayKnown ? today() : undefined}
                  onChange={(e) => {
                    dayTyped.current = true;
                    setPaymentDay(e.target.value);
                  }}
                  required
                  className="w-full px-3 py-2 bg-white dark:bg-slate-700 border border-slate-300 dark:border-slate-600 rounded-lg text-slate-900 dark:text-white focus:outline-none focus:ring-2 focus:ring-brand-harbour-500"
                />
              </div>
              <div>
                <label className="block text-sm font-medium text-slate-700 dark:text-slate-300 mb-1">
                  Payment Method *
                </label>
                <select
                  value={paymentMethod}
                  onChange={(e) => setPaymentMethod(e.target.value)}
                  className="w-full px-3 py-2 bg-white dark:bg-slate-700 border border-slate-300 dark:border-slate-600 rounded-lg text-slate-900 dark:text-white focus:outline-none focus:ring-2 focus:ring-brand-harbour-500"
                >
                  <option value="BANK_TRANSFER">Bank Transfer</option>
                  <option value="CREDIT_CARD">Credit Card</option>
                  <option value="CASH">Cash</option>
                  <option value="CHEQUE">Cheque</option>
                  <option value="PAYPAL">PayPal</option>
                  <option value="OTHER">Other</option>
                </select>
              </div>
              <div>
                <label className="block text-sm font-medium text-slate-700 dark:text-slate-300 mb-1">
                  Reference Number
                </label>
                <input
                  type="text"
                  value={paymentReference}
                  onChange={(e) => setPaymentReference(e.target.value)}
                  placeholder="Transaction ID, Cheque #, etc."
                  className="w-full px-3 py-2 bg-white dark:bg-slate-700 border border-slate-300 dark:border-slate-600 rounded-lg text-slate-900 dark:text-white focus:outline-none focus:ring-2 focus:ring-brand-harbour-500"
                />
              </div>
              <div>
                <label className="block text-sm font-medium text-slate-700 dark:text-slate-300 mb-1">
                  Notes
                </label>
                <textarea
                  value={paymentNotes}
                  onChange={(e) => setPaymentNotes(e.target.value)}
                  rows={3}
                  className="w-full px-3 py-2 bg-white dark:bg-slate-700 border border-slate-300 dark:border-slate-600 rounded-lg text-slate-900 dark:text-white focus:outline-none focus:ring-2 focus:ring-brand-harbour-500"
                />
              </div>
              <div className="flex gap-3 pt-4">
                <button
                  type="button"
                  onClick={() => setShowRecordPayment(false)}
                  disabled={recordingPayment}
                  className="flex-1 px-4 py-2 border border-slate-300 dark:border-slate-600 text-slate-700 dark:text-slate-300 rounded-lg hover:bg-slate-50 dark:hover:bg-slate-700 transition-colors"
                >
                  Cancel
                </button>
                <button
                  type="submit"
                  disabled={recordingPayment || !dayKnown}
                  className="flex-1 px-4 py-2 bg-emerald-500 hover:bg-emerald-600 text-white rounded-lg transition-colors disabled:opacity-50"
                >
                  {recordingPayment ? "Recording..." : "Record Payment"}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}

      {/* Delete invoice confirmation dialog */}
      {showDeleteDialog && invoice && (
        <div
          className="fixed inset-0 bg-black/50 flex items-center justify-center z-50 p-4"
          onClick={() => !deleting && setShowDeleteDialog(false)}
          role="dialog"
          aria-modal="true"
          aria-labelledby="delete-dialog-title"
        >
          <div
            className="bg-white dark:bg-slate-800 rounded-xl border border-slate-200 dark:border-slate-700 max-w-md w-full p-6 shadow-xl"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="flex items-center justify-between mb-4">
              <h2
                id="delete-dialog-title"
                className="text-xl font-semibold text-destructive"
              >
                Delete invoice
              </h2>
              <button
                onClick={() => !deleting && setShowDeleteDialog(false)}
                disabled={deleting}
                className="p-1.5 rounded-lg hover:bg-slate-100 dark:hover:bg-slate-700 text-slate-500 dark:text-slate-400 transition-colors disabled:opacity-50"
                aria-label="Close"
              >
                <X className="h-5 w-5" />
              </button>
            </div>
            <p className="text-slate-600 dark:text-slate-300 mb-6">
              Are you sure you want to delete invoice{" "}
              <strong className="text-slate-900 dark:text-white">
                {invoice.invoiceNumber}
              </strong>
              ? This action cannot be undone.
            </p>
            <div className="flex gap-3">
              <button
                type="button"
                onClick={() => !deleting && setShowDeleteDialog(false)}
                disabled={deleting}
                className="flex-1 px-4 py-2.5 border border-slate-300 dark:border-slate-600 rounded-lg text-slate-700 dark:text-slate-300 hover:bg-slate-50 dark:hover:bg-slate-700/50 transition-colors disabled:opacity-50"
              >
                Cancel
              </button>
              <button
                type="button"
                onClick={handleDelete}
                disabled={deleting}
                className="flex-1 px-4 py-2.5 bg-red-600 hover:bg-red-700 text-white rounded-lg font-medium transition-colors disabled:opacity-60 disabled:cursor-not-allowed flex items-center justify-center gap-2"
              >
                {deleting ? (
                  <span className="inline-block h-4 w-4 border-2 border-brand-mist dark:border-white/30 border-t-white rounded-full animate-spin" />
                ) : (
                  <Trash2 className="h-4 w-4" />
                )}
                {deleting ? "Deleting..." : "Delete"}
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
