"use client";

import { currentS500Citations } from "@/lib/nir-standards-mapping";
import { useRef, useState } from "react";
import { useSession } from "next-auth/react";
import {
  Droplets,
  Flame,
  Wind,
  Bug,
  FlaskConical,
  Calculator,
  Printer,
  RotateCcw,
  Save,
  FileText,
  Loader2,
} from "lucide-react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import toast from "react-hot-toast";
import { quoteToInvoiceLineItems } from "@/lib/quotes/quote-calc";
import { apiErrorMessage } from "@/lib/api-error-message";
import { addDaysLocalDateInputValue } from "@/lib/invoices/calc";
import { postInvoiceOnce } from "@/lib/invoices/post-invoice-once";
import {
  readBlockedPricing,
  type BlockedPricing,
} from "@/lib/pricing/blocked-line";
import { BlockedPricingNotice } from "@/components/pricing/BlockedPricingNotice";
import { useOrganizationGst } from "@/hooks/use-organization-gst";
import { DashboardListPageHeader } from "@/app/dashboard/components/DashboardListPageHeader";
import { DashboardPageFrame } from "@/app/dashboard/components/DashboardPageFrame";
import { ADVANCED_WORKSPACE_EYEBROW } from "@/lib/dashboard/simple-dashboard-theme";
import { workspaceHubLinks } from "@/lib/dashboard/workspace-secondary-links";

/* ─── Types ─── */

interface QuoteLineItem {
  description: string;
  qty: number;
  unit: string;
  rate: number;
  subtotal: number;
  /** RA-7896: the line ex GST and inc GST, worked out per line by the server. */
  exGST: number;
  incGST: number;
}

interface QuoteResponse {
  quoteNumber: string;
  quoteDate: string;
  jobType: string;
  standardApplied: string;
  applicableStandards: string[];
  safety?: {
    mouldActive: boolean;
    airMoverQty: number;
    advisories: { severity: "critical" | "warning"; text: string }[];
  };
  contractor: {
    businessName: string;
    abn: string;
    address: string;
    phone: string;
    email: string;
    logo: string;
  };
  client: { name: string; address: string; phone: string; email: string };
  lineItems: QuoteLineItem[];
  /** The minimum-charge top-up row the invoice draft carries, if any. */
  minimumChargeLine?: {
    description: string;
    exGST: number;
    incGST: number;
  } | null;
  subtotalExGST: number;
  gst: number;
  totalIncGST: number;
  minimumApplied: boolean;
  minimumChargeAmount: number;
  jobDescription: string;
  pricingSource?: string;
  pricingNote?: string;
}

/* ─── Job Type Definitions ─── */

const JOB_TYPES = [
  {
    id: "water",
    label: "Water Damage",
    icon: Droplets,
    standard: "AS-IICRC S500:2025",
    color: "text-blue-500",
  },
  {
    id: "mould",
    label: "Mould Remediation",
    icon: FlaskConical,
    standard: "IICRC S520",
    color: "text-success",
  },
  {
    id: "fire",
    label: "Fire & Smoke",
    icon: Flame,
    standard: "BSR/IICRC S700",
    color: "text-orange-500",
  },
  {
    id: "storm",
    label: "Storm Damage",
    icon: Wind,
    standard: "AS-IICRC S500:2025",
    color: "text-brand-harbour-500",
  },
  {
    id: "bioclean",
    label: "Biohazard",
    icon: Bug,
    standard: "IICRC S540",
    color: "text-destructive",
  },
] as const;

/* ─── Default Form State ─── */

const DEFAULT_FORM = {
  affectedAreaM2: 45,
  numberOfRooms: 3,
  dryingDays: 4,
  labourHours: 16,
  labourTier: "qualifiedTechnician" as string,
  labourPeriod: "NormalHours" as string,
  airMoversAxial: 4,
  airMoversCentrifugal: 0,
  dehumidifiersLGR: 2,
  dehumidifiersDesiccant: 0,
  afdUnitsLarge: 0,
  extractionTruckMountedHours: 2,
  extractionElectricHours: 0,
  injectionDryingDays: 0,
  includeCallOut: true,
  includeAdminFee: true,
  includeThermalCamera: false,
  mouldActive: false,
  clientName: "",
  clientAddress: "",
  clientPhone: "",
  clientEmail: "",
  jobDescription: "",
};

/* ─── Component ─── */

export default function QuotePage() {
  const {
    treatment: gstTreatment,
    ready: gstReady,
    failed: gstFailed,
    today,
  } = useOrganizationGst();
  // RA-7743: the quote's own GST comes from /api/calculate, but the invoice
  // draft is built with this client-side rate, which starts at the AU default.
  // No draft until the tenant's own treatment is known.
  const gstKnown = gstReady && !gstFailed;
  const router = useRouter();
  const [selectedJobType, setSelectedJobType] = useState<string | null>(null);
  const [form, setForm] = useState(DEFAULT_FORM);
  const [quoteResult, setQuoteResult] = useState<QuoteResponse | null>(null);
  const [blockedQuote, setBlockedQuote] = useState<BlockedPricing | null>(null);
  const [calculating, setCalculating] = useState(false);
  const [savingEstimate, setSavingEstimate] = useState(false);
  const { data: session } = useSession();
  const [savingInvoice, setSavingInvoice] = useState(false);
  const [savedEstimateId, setSavedEstimateId] = useState<string | null>(null);
  const [savedInvoiceId, setSavedInvoiceId] = useState<string | null>(null);
  // RA-7710: a toast disappears after four seconds, so a failed invoice draft
  // also leaves its reason on the page until the next attempt.
  const [invoiceError, setInvoiceError] = useState<string | null>(null);

  /**
   * A critical advisory means the quote AS CONFIGURED is unsafe to act on --
   * Phase 1 air movers priced over active mould, which S520 forbids.
   *
   * Saving is what turns a quote into a document someone works from, so it is
   * blocked rather than merely warned about: an advisory you can click straight
   * past is decoration. Print is deliberately left alone -- that is the operator
   * reading their own screen, not creating a record. Fix the conflict by pricing
   * the air movers to Phase 2 or correcting the mould flag, and the buttons
   * return.
   */
  const hasCriticalSafetyConflict = Boolean(
    quoteResult?.safety?.advisories?.some((a) => a.severity === "critical"),
  );

  const updateField = (field: string, value: string | number | boolean) => {
    setForm((prev) => ({ ...prev, [field]: value }));
  };

  const handleCalculate = async () => {
    if (!selectedJobType) return;
    setCalculating(true);
    setQuoteResult(null);
    setBlockedQuote(null);
    setInvoiceError(null);
    try {
      const res = await fetch("/api/calculate", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ jobType: selectedJobType, ...form }),
      });
      if (!res.ok) {
        const err = await res.json().catch(() => null);
        // RA-8281 (B2): a rate that is not set is shown line by line.
        const blocked = readBlockedPricing(err);
        if (blocked) {
          setBlockedQuote(blocked);
          return;
        }
        toast.error(apiErrorMessage(err) ?? "Calculation failed");
        return;
      }
      const data: QuoteResponse = await res.json();
      setQuoteResult(data);
      toast.success("Quote calculated successfully");
    } catch {
      toast.error("Network error — please try again");
    } finally {
      setCalculating(false);
    }
  };

  const handleReset = () => {
    setSelectedJobType(null);
    setForm(DEFAULT_FORM);
    setQuoteResult(null);
    setBlockedQuote(null);
  };

  const handlePrint = () => {
    window.print();
  };

  const handleSaveEstimate = async () => {
    if (!quoteResult) return;
    setSavingEstimate(true);
    try {
      const res = await fetch("/api/restoration-documents", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          documentType: "ESTIMATE",
          documentNumber: quoteResult.quoteNumber,
          title: `${quoteResult.jobType} quote — ${quoteResult.client.name || "Client"}`,
          data: {
            source: "quote_generator",
            quote: quoteResult,
            formSnapshot: { jobType: selectedJobType, ...form },
          },
        }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        toast.error(data?.error?.message || data?.error || "Failed to save estimate");
        return;
      }
      const id = data.document?.id as string | undefined;
      if (id) {
        setSavedEstimateId(id);
        toast.success("Saved as Restoration Document (Estimate)");
      } else {
        toast.success("Estimate saved");
      }
    } catch {
      toast.error("Network error — could not save estimate");
    } finally {
      setSavingEstimate(false);
    }
  };

  // The quote an invoice was made from, so pressing again makes no other.
  const made = useRef<QuoteResponse | null>(null);
  // The dates of the first try, kept for that quote: trying again after midnight
  // must send the very same invoice.
  const dates = useRef<{ of: QuoteResponse; invoiceDate: string; dueDate: string } | null>(null);

  const handleCreateInvoiceDraft = async () => {
    if (!quoteResult || !gstKnown || made.current === quoteResult) return;
    setInvoiceError(null);
    const fail = (message: string) => {
      setInvoiceError(message);
      toast.error(message);
    };
    const email = quoteResult.client?.email?.trim();
    if (!email) {
      fail(
        "Add a client email to the quote, then calculate again. The draft invoice needs it so you can send it from Billing → Invoices.",
      );
      return;
    }
    setSavingInvoice(true);
    try {
      if (dates.current?.of !== quoteResult) {
        const invoicedOn = today();
        dates.current = {
          of: quoteResult,
          invoiceDate: invoicedOn,
          dueDate: addDaysLocalDateInputValue(new Date(`${invoicedOn}T00:00:00`), 14),
        };
      }
      const { invoiceDate, dueDate } = dates.current;
      const lineItems = quoteToInvoiceLineItems(
        quoteResult,
        gstTreatment.ratePercent,
      );

      const posted = await postInvoiceOnce(session?.user?.id ?? "", {
        customerName: quoteResult.client.name || "Quote client",
        customerEmail: email,
        customerPhone: quoteResult.client.phone || undefined,
        customerAddress: quoteResult.client.address || undefined,
        invoiceDate,
        dueDate,
        notes: `Created from Quote Generator ${quoteResult.quoteNumber}`,
        source: "quote_generator",
        lineItems,
      });
      if (posted.kind !== "made") {
        fail(posted.message);
        return;
      }
      made.current = quoteResult;
      setSavedInvoiceId(posted.id);
      toast.success(
        posted.already
          ? "That invoice draft was already made. Here it is."
          : "AR Invoice draft created",
      );
      router.push(`/dashboard/invoices/${posted.id}`);
    } catch {
      fail("Could not create the invoice draft. Please try again.");
    } finally {
      setSavingInvoice(false);
    }
  };

  const fmt = (n: number) =>
    n.toLocaleString("en-AU", { style: "currency", currency: "AUD" });

  /* ─── Render ─── */
  return (
    <DashboardPageFrame className="mx-auto max-w-9xl space-y-6 pb-10 pt-2">
      <DashboardListPageHeader
        eyebrow={ADVANCED_WORKSPACE_EYEBROW}
        title="Quote Generator"
        description="Generate quotes from Company Pricing rates. Save as a restoration estimate or AR invoice draft."
        icon={<Calculator className="h-7 w-7 text-brand-harbour-700 dark:text-brand-harbour-400" aria-hidden />}
        secondaryLinks={workspaceHubLinks({ omitHref: "/dashboard/quote" })}
        primaryAction={
          selectedJobType || quoteResult ? (
            <button
              type="button"
              onClick={handleReset}
              className="inline-flex min-h-11 items-center gap-2 rounded-lg border border-brand-mist dark:border-white/20 bg-brand-navy/5 dark:bg-white/5 px-4 text-sm font-medium text-brand-navy dark:text-white hover:bg-brand-cream dark:hover:bg-white/10"
            >
              <RotateCcw className="w-4 h-4" />
              Start Over
            </button>
          ) : undefined
        }
      />

      {/* Step 1: Job Type Selector */}
      {!quoteResult && (
        <div>
          <h2 className="text-lg font-medium text-slate-800 dark:text-slate-200 mb-3">
            1. Select Job Type
          </h2>
          <div className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-5 gap-3">
            {JOB_TYPES.map((jt) => {
              const Icon = jt.icon;
              const isSelected = selectedJobType === jt.id;
              return (
                <button
                  key={jt.id}
                  onClick={() => setSelectedJobType(jt.id)}
                  className={`relative flex flex-col items-center gap-2 p-4 rounded-xl border-2 transition-all ${
                    isSelected
                      ? "border-blue-500 bg-blue-50 dark:bg-blue-950/30 shadow-md"
                      : "border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-800 hover:border-slate-300 dark:hover:border-slate-600"
                  }`}
                >
                  <Icon
                    className={`w-8 h-8 ${isSelected ? "text-blue-500" : jt.color}`}
                  />
                  <span
                    className={`text-sm font-medium text-center ${isSelected ? "text-blue-700 dark:text-blue-300" : "text-slate-700 dark:text-slate-300"}`}
                  >
                    {jt.label}
                  </span>
                  <span className="text-[10px] text-brand-slate dark:text-slate-500 text-center leading-tight">
                    {currentS500Citations(jt.standard, gstTreatment.country)}
                  </span>
                </button>
              );
            })}
          </div>
        </div>
      )}

      {/* Step 2: Job Inputs Form */}
      {selectedJobType && !quoteResult && (
        <div className="space-y-6">
          <h2 className="text-lg font-medium text-slate-800 dark:text-slate-200">
            2. Enter Job Details
          </h2>

          {/* Client Details */}
          <Section title="Client Details">
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
              <InputField
                label="Client Name"
                value={form.clientName}
                onChange={(v) => updateField("clientName", v)}
              />
              <InputField
                label="Client Phone"
                value={form.clientPhone}
                onChange={(v) => updateField("clientPhone", v)}
              />
              <InputField
                label="Client Email"
                value={form.clientEmail}
                onChange={(v) => updateField("clientEmail", v)}
                className="sm:col-span-2"
              />
              <InputField
                label="Client Address"
                value={form.clientAddress}
                onChange={(v) => updateField("clientAddress", v)}
                className="sm:col-span-2"
              />
              <div className="sm:col-span-2">
                <label className="block text-sm font-medium text-slate-700 dark:text-slate-300 mb-1">
                  Job Description
                </label>
                <textarea
                  value={form.jobDescription}
                  onChange={(e) =>
                    updateField("jobDescription", e.target.value)
                  }
                  rows={3}
                  className="w-full rounded-lg border border-slate-300 dark:border-slate-600 bg-white dark:bg-slate-800 px-3 py-2 text-sm text-slate-900 dark:text-white focus:ring-2 focus:ring-blue-500 focus:border-transparent"
                />
              </div>
            </div>
          </Section>

          {/* Area & Duration */}
          <Section title="Area & Duration">
            <div className="grid grid-cols-1 sm:grid-cols-3 gap-4">
              <NumberField
                label="Affected Area (m²)"
                value={form.affectedAreaM2}
                onChange={(v) => updateField("affectedAreaM2", v)}
                min={1}
              />
              <NumberField
                label="Number of Rooms"
                value={form.numberOfRooms}
                onChange={(v) => updateField("numberOfRooms", v)}
                min={1}
                step={1}
              />
              <NumberField
                label="Drying Days"
                value={form.dryingDays}
                onChange={(v) => updateField("dryingDays", v)}
                min={1}
                step={1}
              />
            </div>
          </Section>

          {/* Labour */}
          <Section title="Labour">
            <div className="grid grid-cols-1 sm:grid-cols-3 gap-4">
              <NumberField
                label="Labour Hours"
                value={form.labourHours}
                onChange={(v) => updateField("labourHours", v)}
                min={0}
              />
              <div>
                <label className="block text-sm font-medium text-slate-700 dark:text-slate-300 mb-1">
                  Labour Tier
                </label>
                <select
                  value={form.labourTier}
                  onChange={(e) => updateField("labourTier", e.target.value)}
                  className="w-full rounded-lg border border-slate-300 dark:border-slate-600 bg-white dark:bg-slate-800 px-3 py-2 text-sm text-slate-900 dark:text-white focus:ring-2 focus:ring-blue-500"
                >
                  <option value="masterQualified">
                    Master Qualified Technician
                  </option>
                  <option value="qualifiedTechnician">
                    Qualified Technician
                  </option>
                  <option value="labourer">Labourer</option>
                </select>
              </div>
              <div>
                <label className="block text-sm font-medium text-slate-700 dark:text-slate-300 mb-1">
                  Time Period
                </label>
                <select
                  value={form.labourPeriod}
                  onChange={(e) => updateField("labourPeriod", e.target.value)}
                  className="w-full rounded-lg border border-slate-300 dark:border-slate-600 bg-white dark:bg-slate-800 px-3 py-2 text-sm text-slate-900 dark:text-white focus:ring-2 focus:ring-blue-500"
                >
                  <option value="NormalHours">Normal Hours</option>
                  <option value="Saturday">Saturday</option>
                  <option value="Sunday">Sunday</option>
                </select>
              </div>
            </div>
          </Section>

          {/* Equipment */}
          <Section title="Equipment">
            <div className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-4 gap-4">
              <NumberField
                label="Air Movers (Axial)"
                value={form.airMoversAxial}
                onChange={(v) => updateField("airMoversAxial", v)}
                min={0}
                step={1}
              />
              <NumberField
                label="Air Movers (Centrifugal)"
                value={form.airMoversCentrifugal}
                onChange={(v) => updateField("airMoversCentrifugal", v)}
                min={0}
                step={1}
              />
              <NumberField
                label="Dehumidifiers (LGR)"
                value={form.dehumidifiersLGR}
                onChange={(v) => updateField("dehumidifiersLGR", v)}
                min={0}
                step={1}
              />
              <NumberField
                label="Dehumidifiers (Desiccant)"
                value={form.dehumidifiersDesiccant}
                onChange={(v) => updateField("dehumidifiersDesiccant", v)}
                min={0}
                step={1}
              />
              <NumberField
                label="AFD Units (Large)"
                value={form.afdUnitsLarge}
                onChange={(v) => updateField("afdUnitsLarge", v)}
                min={0}
                step={1}
              />
              <NumberField
                label="Injection Drying (days)"
                value={form.injectionDryingDays}
                onChange={(v) => updateField("injectionDryingDays", v)}
                min={0}
                step={1}
              />
            </div>
          </Section>

          {/* Extraction */}
          <Section title="Extraction">
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
              <NumberField
                label="Truck-Mounted (hours)"
                value={form.extractionTruckMountedHours}
                onChange={(v) => updateField("extractionTruckMountedHours", v)}
                min={0}
              />
              <NumberField
                label="Electric/Portable (hours)"
                value={form.extractionElectricHours}
                onChange={(v) => updateField("extractionElectricHours", v)}
                min={0}
              />
            </div>
          </Section>

          {/* Options */}
          <Section title="Additional Items">
            <div className="flex flex-wrap gap-6">
              <CheckboxField
                label="Call-Out Fee"
                checked={form.includeCallOut}
                onChange={(v) => updateField("includeCallOut", v)}
              />
              <CheckboxField
                label="Administration Fee"
                checked={form.includeAdminFee}
                onChange={(v) => updateField("includeAdminFee", v)}
              />
              <CheckboxField
                label="Thermal Camera Assessment"
                checked={form.includeThermalCamera}
                onChange={(v) => updateField("includeThermalCamera", v)}
              />
              {/* Job type alone cannot express a WATER job with mould growth,
                  which is the case most likely to be mis-priced -- nobody
                  relabels a burst-pipe claim as a "mould job". */}
              <CheckboxField
                label="Active mould on this job"
                checked={form.mouldActive}
                onChange={(v) => updateField("mouldActive", v)}
              />
            </div>
          </Section>

          {/* Calculate Button */}
          <button
            onClick={handleCalculate}
            disabled={calculating}
            className="w-full flex items-center justify-center gap-2 px-6 py-3 text-white font-semibold bg-blue-600 hover:bg-blue-700 disabled:opacity-50 disabled:cursor-not-allowed rounded-xl transition-colors shadow-lg shadow-blue-500/20"
          >
            <Calculator className="w-5 h-5" />
            {calculating ? "Calculating..." : "Calculate Quote"}
          </button>
        </div>
      )}

      {blockedQuote && !quoteResult && (
        <BlockedPricingNotice blocked={blockedQuote} title="Quote" />
      )}

      {/* Step 3: Quote Result (Printable) */}
      {quoteResult && (
        <div className="space-y-4">
          <div className="flex flex-wrap items-center justify-between gap-3 print:hidden">
            <h2 className="text-lg font-medium text-slate-800 dark:text-slate-200">
              Quote Generated
            </h2>
            <div className="flex flex-wrap items-center gap-2">
              <button
                type="button"
                onClick={handleSaveEstimate}
                disabled={savingEstimate || hasCriticalSafetyConflict}
                title={
                  hasCriticalSafetyConflict
                    ? "Resolve the safety conflict above before saving this quote as a document."
                    : undefined
                }
                className="flex items-center gap-2 px-4 py-2 text-sm font-medium text-white bg-teal-600 rounded-lg hover:bg-teal-700 disabled:opacity-50"
              >
                {savingEstimate ? (
                  <Loader2 className="w-4 h-4 animate-spin" />
                ) : (
                  <Save className="w-4 h-4" />
                )}
                Save as Estimate
              </button>
              <button
                type="button"
                onClick={handleCreateInvoiceDraft}
                disabled={
                  savingInvoice || hasCriticalSafetyConflict || !gstKnown
                }
                title={
                  hasCriticalSafetyConflict
                    ? "Resolve the safety conflict above before creating an invoice from this quote."
                    : undefined
                }
                className="flex items-center gap-2 px-4 py-2 text-sm font-medium text-slate-800 bg-white border border-slate-300 rounded-lg hover:bg-slate-50 dark:bg-slate-900 dark:text-white dark:border-slate-600 disabled:opacity-50"
              >
                {savingInvoice ? (
                  <Loader2 className="w-4 h-4 animate-spin" />
                ) : (
                  <FileText className="w-4 h-4" />
                )}
                Create Invoice Draft
              </button>
              <button
                type="button"
                onClick={handlePrint}
                className="flex items-center gap-2 px-4 py-2 text-sm font-medium text-white bg-brand-navy dark:bg-white dark:text-slate-800 rounded-lg hover:opacity-90 transition-opacity"
              >
                <Printer className="w-4 h-4" />
                Print / Save PDF
              </button>
            </div>
          </div>
          {gstFailed && (
            <div
              role="alert"
              className="print:hidden rounded-lg border border-red-300 bg-red-50 px-4 py-3 text-sm text-red-800 dark:border-red-800/60 dark:bg-red-950/30 dark:text-red-200"
            >
              We couldn&apos;t load your GST settings, so an invoice draft
              can&apos;t be created from this quote. Reload the page to try
              again.
            </div>
          )}
          {invoiceError && (
            <div
              role="alert"
              className="print:hidden rounded-lg border border-red-300 bg-red-50 px-4 py-3 text-sm text-red-800 dark:border-red-800/60 dark:bg-red-950/30 dark:text-red-200"
            >
              <p className="font-medium">Invoice draft not created</p>
              <p className="mt-1">{invoiceError}</p>
            </div>
          )}
          {(savedEstimateId || savedInvoiceId || quoteResult.pricingNote) && (
            <div className="print:hidden rounded-lg border border-slate-200 bg-slate-50 px-4 py-3 text-sm text-slate-600 dark:border-slate-700 dark:bg-slate-900/50 dark:text-slate-300 space-y-1">
              {quoteResult.pricingNote && <p>{quoteResult.pricingNote}</p>}
              {savedEstimateId && (
                <p>
                  Estimate saved —{" "}
                  <Link
                    href={`/dashboard/restoration-documents/invoice/${savedEstimateId}`}
                    className="font-medium text-teal-700 underline dark:text-teal-400"
                  >
                    open document
                  </Link>
                </p>
              )}
              {savedInvoiceId && (
                <p>
                  Invoice draft —{" "}
                  <Link
                    href={`/dashboard/invoices/${savedInvoiceId}`}
                    className="font-medium text-blue-700 underline dark:text-blue-400"
                  >
                    open invoice
                  </Link>
                </p>
              )}
            </div>
          )}

          <div
            id="quote-print-content"
            className="bg-white dark:bg-slate-800 border border-slate-200 dark:border-slate-700 rounded-xl p-8 space-y-6 print:border-none print:shadow-none print:rounded-none print:p-0"
          >
            {/* Contractor Header */}
            <div className="flex items-start justify-between border-b border-slate-200 dark:border-slate-700 pb-6">
              <div>
                {quoteResult.contractor.logo && (
                  <img
                    src={quoteResult.contractor.logo}
                    alt="Logo"
                    className="h-12 mb-2"
                  />
                )}
                <h3 className="text-xl font-bold text-slate-900 dark:text-white">
                  {quoteResult.contractor.businessName || "Your Business"}
                </h3>
                {quoteResult.contractor.abn && (
                  <p className="text-sm text-slate-500">
                    ABN: {quoteResult.contractor.abn}
                  </p>
                )}
                {quoteResult.contractor.address && (
                  <p className="text-sm text-slate-500">
                    {quoteResult.contractor.address}
                  </p>
                )}
                <div className="text-sm text-slate-500 space-x-3">
                  {quoteResult.contractor.phone && (
                    <span>{quoteResult.contractor.phone}</span>
                  )}
                  {quoteResult.contractor.email && (
                    <span>{quoteResult.contractor.email}</span>
                  )}
                </div>
              </div>
              <div className="text-right">
                <h2 className="text-2xl font-bold text-blue-600">QUOTE</h2>
                <p className="text-sm text-slate-500 mt-1">
                  {quoteResult.quoteNumber}
                </p>
                <p className="text-sm text-slate-500">
                  {new Date(quoteResult.quoteDate).toLocaleDateString("en-AU", {
                    day: "numeric",
                    month: "long",
                    year: "numeric",
                  })}
                </p>
              </div>
            </div>

            {/* RA-7005 safety reconciliation. Shown ABOVE the priced lines
                because a critical advisory means the quote as configured must
                not be sent -- pricing Phase 1 air movers over active mould is
                what reconcile-pricing-safety.ts calls remediation negligence
                (S520). Burying it under the total would make it a footnote. */}
            {quoteResult.safety?.advisories &&
              quoteResult.safety.advisories.length > 0 && (
                <div className="space-y-2">
                  {quoteResult.safety.advisories.map((advisory, i) => (
                    <div
                      key={i}
                      role="alert"
                      className={
                        advisory.severity === "critical"
                          ? "rounded-md border border-red-300 bg-red-50 p-3 dark:border-red-800/60 dark:bg-red-950/30"
                          : "rounded-md border border-amber-300 bg-amber-50 p-3 dark:border-amber-800/60 dark:bg-amber-950/30"
                      }
                    >
                      <p
                        className={
                          advisory.severity === "critical"
                            ? "text-xs font-semibold uppercase tracking-wider text-red-700 dark:text-red-400"
                            : "text-xs font-semibold uppercase tracking-wider text-amber-700 dark:text-amber-400"
                        }
                      >
                        {advisory.severity === "critical"
                          ? "Do not send — safety conflict"
                          : "Check before sending"}
                      </p>
                      <p className="mt-1 text-sm text-slate-700 dark:text-slate-200">
                        {advisory.text}
                      </p>
                    </div>
                  ))}
                </div>
              )}

            {/* Client & Job Info */}
            <div className="grid grid-cols-2 gap-6">
              <div>
                <h4 className="text-xs font-semibold text-brand-slate dark:text-slate-400 uppercase tracking-wider mb-1">
                  Client
                </h4>
                {quoteResult.client.name && (
                  <p className="text-sm font-medium text-slate-900 dark:text-white">
                    {quoteResult.client.name}
                  </p>
                )}
                {quoteResult.client.address && (
                  <p className="text-sm text-slate-500">
                    {quoteResult.client.address}
                  </p>
                )}
                {quoteResult.client.phone && (
                  <p className="text-sm text-slate-500">
                    {quoteResult.client.phone}
                  </p>
                )}
                {quoteResult.client.email && (
                  <p className="text-sm text-slate-500">
                    {quoteResult.client.email}
                  </p>
                )}
              </div>
              <div>
                <h4 className="text-xs font-semibold text-brand-slate dark:text-slate-400 uppercase tracking-wider mb-1">
                  Job Details
                </h4>
                <p className="text-sm font-medium text-slate-900 dark:text-white">
                  {quoteResult.jobType}
                </p>
                <p className="text-sm text-slate-500">
                  Standard: {quoteResult.standardApplied}
                </p>
                {quoteResult.jobDescription && (
                  <p className="text-sm text-slate-500 mt-1">
                    {quoteResult.jobDescription}
                  </p>
                )}
              </div>
            </div>

            {/* Line Items Table */}
            <div className="overflow-x-auto">
              <table className="w-full text-sm">
                <thead>
                  <tr className="border-b-2 border-slate-200 dark:border-slate-600">
                    <th className="text-left py-2 pr-4 font-semibold text-slate-700 dark:text-slate-300">
                      Description
                    </th>
                    <th className="text-right py-2 px-2 font-semibold text-slate-700 dark:text-slate-300 w-16">
                      Qty
                    </th>
                    <th className="hidden sm:table-cell text-center py-2 px-2 font-semibold text-slate-700 dark:text-slate-300 w-20">
                      Unit
                    </th>
                    <th className="text-right py-2 px-2 font-semibold text-slate-700 dark:text-slate-300 w-24">
                      Rate
                    </th>
                    <th className="text-right py-2 px-2 font-semibold text-slate-700 dark:text-slate-300 w-28">
                      Ex GST
                    </th>
                    <th className="text-right py-2 pl-2 font-semibold text-slate-700 dark:text-slate-300 w-28">
                      Inc GST
                    </th>
                  </tr>
                </thead>
                <tbody>
                  {quoteResult.lineItems.map((item, i) => (
                    <tr
                      key={i}
                      className="border-b border-slate-100 dark:border-slate-700/50"
                    >
                      <td className="py-2 pr-4 text-slate-800 dark:text-slate-200">
                        {item.description}
                      </td>
                      <td className="py-2 px-2 text-right text-slate-600 dark:text-slate-400">
                        {item.qty}
                      </td>
                      <td className="hidden sm:table-cell py-2 px-2 text-center text-slate-600 dark:text-slate-400">
                        {item.unit}
                      </td>
                      <td className="py-2 px-2 text-right text-slate-600 dark:text-slate-400">
                        {fmt(item.rate)}
                      </td>
                      <td className="py-2 px-2 text-right text-slate-800 dark:text-slate-200">
                        {fmt(item.exGST)}
                      </td>
                      <td className="py-2 pl-2 text-right font-medium text-slate-800 dark:text-slate-200">
                        {fmt(item.incGST)}
                      </td>
                    </tr>
                  ))}
                  {/* RA-7896: the minimum-charge top-up is its own row, priced
                      per line like the invoice draft line it becomes, so the
                      rows add up to the totals below. */}
                  {quoteResult.minimumChargeLine && (
                    <tr className="border-b border-slate-100 dark:border-slate-700/50">
                      <td className="py-2 pr-4 text-slate-800 dark:text-slate-200">
                        {quoteResult.minimumChargeLine.description}
                      </td>
                      <td className="py-2 px-2" />
                      <td className="hidden sm:table-cell py-2 px-2" />
                      <td className="py-2 px-2" />
                      <td className="py-2 px-2 text-right text-slate-800 dark:text-slate-200">
                        {fmt(quoteResult.minimumChargeLine.exGST)}
                      </td>
                      <td className="py-2 pl-2 text-right font-medium text-slate-800 dark:text-slate-200">
                        {fmt(quoteResult.minimumChargeLine.incGST)}
                      </td>
                    </tr>
                  )}
                </tbody>
              </table>
            </div>

            {/* Totals */}
            <div className="flex justify-end">
              <div className="w-72 space-y-2">
                <div className="flex justify-between text-sm text-slate-600 dark:text-slate-400">
                  <span>Subtotal (ex GST)</span>
                  <span className="font-medium text-slate-800 dark:text-slate-200">
                    {fmt(quoteResult.subtotalExGST)}
                  </span>
                </div>
                <div className="flex justify-between text-sm text-slate-600 dark:text-slate-400">
                  <span>GST</span>
                  <span>{fmt(quoteResult.gst)}</span>
                </div>
                <div className="flex justify-between text-lg font-bold border-t-2 border-slate-300 dark:border-slate-600 pt-2 text-slate-900 dark:text-white">
                  <span>Total (inc GST)</span>
                  <span>{fmt(quoteResult.totalIncGST)}</span>
                </div>
              </div>
            </div>

            {/* Minimum charge notice */}
            {quoteResult.minimumApplied && (
              <div className="bg-warning-subtle border border-warning-subtle-foreground/30 rounded-lg p-3 text-sm text-warning-subtle-foreground">
                A minimum charge of {fmt(quoteResult.minimumChargeAmount)} (ex
                GST) has been applied in accordance with industry minimum
                engagement standards.
              </div>
            )}

            {/* Footer */}
            <div className="border-t border-slate-200 dark:border-slate-700 pt-4 text-xs text-brand-slate dark:text-slate-400 space-y-1">
              <p>
                This quote is valid for 30 days from the date of issue.
              </p>
              <p>
                Reference standard: {quoteResult.standardApplied}.
              </p>
              <p>
                Prices are in Australian Dollars (AUD) and include GST where
                indicated.
              </p>
            </div>
          </div>
        </div>
      )}
    </DashboardPageFrame>
  );
}

/* ─── Reusable Sub-components ─── */

function Section({
  title,
  children,
}: {
  title: string;
  children: React.ReactNode;
}) {
  return (
    <div className="bg-white dark:bg-slate-800 border border-slate-200 dark:border-slate-700 rounded-xl p-5">
      <h3 className="text-sm font-semibold text-slate-700 dark:text-slate-300 uppercase tracking-wider mb-3">
        {title}
      </h3>
      {children}
    </div>
  );
}

function InputField({
  label,
  value,
  onChange,
  className = "",
}: {
  label: string;
  value: string;
  onChange: (v: string) => void;
  className?: string;
}) {
  return (
    <div className={className}>
      <label className="block text-sm font-medium text-slate-700 dark:text-slate-300 mb-1">
        {label}
      </label>
      <input
        type="text"
        value={value}
        onChange={(e) => onChange(e.target.value)}
        className="w-full rounded-lg border border-slate-300 dark:border-slate-600 bg-white dark:bg-slate-800 px-3 py-2 text-sm text-slate-900 dark:text-white focus:ring-2 focus:ring-blue-500 focus:border-transparent"
      />
    </div>
  );
}

function NumberField({
  label,
  value,
  onChange,
  min = 0,
  step = 1,
}: {
  label: string;
  value: number;
  onChange: (v: number) => void;
  min?: number;
  step?: number;
}) {
  return (
    <div>
      <label className="block text-sm font-medium text-slate-700 dark:text-slate-300 mb-1">
        {label}
      </label>
      <input
        type="number"
        value={value}
        onChange={(e) => onChange(Number(e.target.value))}
        min={min}
        step={step}
        className="w-full rounded-lg border border-slate-300 dark:border-slate-600 bg-white dark:bg-slate-800 px-3 py-2 text-sm text-slate-900 dark:text-white focus:ring-2 focus:ring-blue-500 focus:border-transparent"
      />
    </div>
  );
}

function CheckboxField({
  label,
  checked,
  onChange,
}: {
  label: string;
  checked: boolean;
  onChange: (v: boolean) => void;
}) {
  return (
    <label className="flex items-center gap-2 cursor-pointer">
      <input
        type="checkbox"
        checked={checked}
        onChange={(e) => onChange(e.target.checked)}
        className="rounded border-slate-300 dark:border-slate-600 text-blue-600 focus:ring-blue-500"
      />
      <span className="text-sm text-slate-700 dark:text-slate-300">
        {label}
      </span>
    </label>
  );
}
