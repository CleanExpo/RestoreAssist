"use client";

import { useState, useEffect, useRef } from "react";
import {
  ArrowLeft,
  FileText,
  ClipboardList,
  DollarSign,
  FileSignature,
  MessageSquare,
  Receipt,
  CheckSquare,
  Download,
  Share2,
  Check,
  Loader2,
  Mail,
} from "lucide-react";
import { useRouter } from "next/navigation";
import { resolveClientRecipient } from "@/lib/client-recipient";
import {
  reportStandard,
  resolveClaimProfile,
  writersUnavailableNotice,
} from "@/lib/claims/claim-profiles";
import {
  standardCite,
  type StandardKey,
} from "@/lib/nir-standards-mapping";

/**
 * RA-8282: the PDF button names the standard the report is aligned to for its
 * claim type (S500 water, S520 mould, S700 fire), and never says "compliant".
 */
function pdfButtonTitle(std: StandardKey | null): string {
  return std
    ? `Download the PDF report (aligned to IICRC ${standardCite(std)})`
    : "Download the PDF report";
}
import Link from "next/link";
import { useSession } from "next-auth/react";
import InspectionReportViewer from "@/components/InspectionReportViewer";
import ScopeOfWorksViewer from "@/components/ScopeOfWorksViewer";
import CostEstimationViewer from "@/components/CostEstimationViewer";
import AuthorityFormsViewer from "@/components/AuthorityFormsViewer";
import ApprovalPanel from "@/components/reports/ApprovalPanel";
import { ClientSummaryWidget } from "@/components/ClientSummaryWidget";
import DocumentExportPackage from "@/components/DocumentExportPackage";
import {
  WeaknessFindingsPanel,
  type WeaknessGateState,
} from "@/components/reports/weakness-findings-panel";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog";
import toast from "react-hot-toast";
import { apiErrorMessage } from "@/lib/api-error-message";
import { StartClaimProgressButton } from "@/components/claims/StartClaimProgressButton";
import {
  parseApiError,
  type ParsedApiError,
} from "@/lib/client/parse-api-error";
import { DetailLoadErrorPanel } from "@/components/dashboard/DetailLoadErrorPanel";
import { ReportClientSendChecklist } from "@/components/reports/ReportClientSendChecklist";
import { ReportDetailHonestyPanel } from "@/components/reports/ReportDetailHonestyPanel";

export default function ReportDetailPage({
  params,
}: {
  params: Promise<{ id: string }>;
}) {
  const router = useRouter();
  const { data: session } = useSession();
  const [report, setReport] = useState<any>(null);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<ParsedApiError | null>(null);
  const [reportId, setReportId] = useState<string | null>(null);
  const [activeTab, setActiveTab] = useState<
    "inspection" | "scope" | "cost" | "authority" | "approvals" | "package"
  >("inspection");
  const [sharingInsurer, setSharingInsurer] = useState(false);
  const [insurerLinkCopied, setInsurerLinkCopied] = useState(false);
  const [emailingClient, setEmailingClient] = useState(false);
  // RA-7632: kept only while an attempt got no response at all, so a retry
  // replays that attempt instead of emailing the client twice.
  const emailClientIdempotencyKey = useRef<string | null>(null);

  // RA-5041 (UI follow-up): the weakness-check route is advisory-only —
  // this page is what turns an unresolved P0 finding into a hard stop.
  // `p0Acknowledged` is re-armed on every fresh run (onRunStart) so a stale
  // acknowledgement from a previous run can never wave through new P0s.
  const [weaknessGate, setWeaknessGate] = useState<WeaknessGateState>({
    hasUnresolvedP0: false,
    p0Count: 0,
  });
  const [p0Acknowledged, setP0Acknowledged] = useState(false);
  const [pendingExportAction, setPendingExportAction] = useState<
    (() => void) | null
  >(null);

  function requestExport(action: () => void) {
    if (weaknessGate.hasUnresolvedP0) {
      setPendingExportAction(() => action);
      return;
    }
    action();
  }

  useEffect(() => {
    const getParams = async () => {
      const resolvedParams = await params;
      setReportId(resolvedParams.id);
    };
    getParams();
  }, [params]);

  const fetchReportData = async () => {
    if (!reportId) return;
    try {
      setLoading(true);
      setLoadError(null);
      const reportResponse = await fetch(`/api/reports/${reportId}`);
      if (reportResponse.ok) {
        const reportData = await reportResponse.json();
        setReport(reportData);
      } else {
        setReport(null);
        setLoadError(await parseApiError(reportResponse));
      }
    } catch (err) {
      setReport(null);
      setLoadError({
        code: "NETWORK",
        message: "Could not reach the server. Check your connection and retry.",
        status: 0,
      });
      console.error("Error fetching report:", err);
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    if (!reportId) return;
    void fetchReportData();
    // eslint-disable-next-line react-hooks/exhaustive-deps -- refetch when id changes only
  }, [reportId]);

  if (loading) {
    return (
      <div className="flex items-center justify-center min-h-screen">
        <div className="animate-spin rounded-full h-8 w-8 border-b-2 border-brand-harbour-500"></div>
      </div>
    );
  }

  if (!loading && (loadError || !report)) {
    return (
      <DetailLoadErrorPanel
        resourceLabel="report"
        error={loadError}
        backHref="/dashboard/reports"
        backLabel="Back to reports"
        onRetry={() => void fetchReportData()}
      />
    );
  }

  const refreshReport = async () => {
    if (!reportId) return;
    try {
      const reportResponse = await fetch(`/api/reports/${reportId}`);
      if (reportResponse.ok) {
        const updatedReport = await reportResponse.json();
        setReport(updatedReport);
      }
    } catch (err) {
      console.error("Error refreshing report:", err);
    }
  };

  const handleDownloadPDF = () => {
    if (!reportId) return;
    // Opens PDF in new tab — browser handles download prompt
    window.open(`/api/reports/${reportId}/pdf`, "_blank");
  };

  const handleShareWithInsurer = async () => {
    if (!reportId) return;
    setSharingInsurer(true);
    try {
      const res = await fetch(`/api/reports/${reportId}/insurer-link`, {
        method: "POST",
      });
      const data = await res.json();
      if (!res.ok) throw new Error(apiErrorMessage(data) ?? "Failed to generate link");
      await navigator.clipboard.writeText(data.url);
      setInsurerLinkCopied(true);
      toast.success(
        `Link copied — valid for ${data.expiresInDays} days. This does not mark the report as sent or delivered.`,
        { duration: 6000 },
      );
      setTimeout(() => setInsurerLinkCopied(false), 3000);
    } catch (err: any) {
      toast.error(err.message ?? "Could not generate insurer link");
    } finally {
      setSharingInsurer(false);
    }
  };

  // RA-7632: emailing the finished report is the delivery record Close Job
  // needs. The server enforces both conditions; this only explains the state.
  const clientEmail: string =
    resolveClientRecipient<{ email?: string | null }>({
      reportClient: report.client,
      inspectionClient: report.inspection?.client,
    })?.email ?? "";
  const canEmailClient =
    report.status === "COMPLETED" && clientEmail.length > 0;
  const emailClientTitle =
    report.status !== "COMPLETED"
      ? "Complete the report before emailing it to the client"
      : clientEmail
        ? `Email this report to ${clientEmail}`
        : "Add an email address to this report's client first";

  const handleEmailClient = async () => {
    if (!reportId) return;
    const idempotencyKey =
      emailClientIdempotencyKey.current ?? globalThis.crypto.randomUUID();
    emailClientIdempotencyKey.current = idempotencyKey;
    setEmailingClient(true);
    try {
      const res = await fetch(`/api/reports/${reportId}/send`, {
        method: "POST",
        headers: { "Idempotency-Key": idempotencyKey },
      });
      // A response arrived, so the outcome is known: the next click is a new
      // request, not a retry of this one.
      emailClientIdempotencyKey.current = null;
      const data = await res.json().catch(() => null);
      if (!res.ok) {
        toast.error(
          apiErrorMessage(data) ?? "Could not email the report to the client",
          { duration: 6000 },
        );
        return;
      }
      toast.success(data?.message ?? "Report emailed to the client", {
        duration: 6000,
      });
    } catch {
      toast.error("Could not reach the server. Please try again.");
    } finally {
      setEmailingClient(false);
    }
  };

  // RA-8899: one claim profile for the whole page. A profile with no AI
  // writers gets a plain notice in the writer tabs instead of generate
  // panels whose buttons the server refuses.
  const claimProfile = resolveClaimProfile({
    hazardType: report?.hazardType,
    claimType: report?.inspection?.claimType,
  }).profile;
  const writersNotice = writersUnavailableNotice(claimProfile);

  return (
    <div className="space-y-6">
      {/* Header */}
      <div className="flex items-center gap-4">
        <button
          onClick={() => router.push("/dashboard/reports")}
          className="p-2 hover:bg-brand-cream dark:hover:bg-slate-800 rounded-lg transition-colors"
          title="Back to Reports"
        >
          <ArrowLeft size={20} />
        </button>
        <div>
          <h1 className="text-2xl font-semibold mb-1">
            {report.reportNumber || report.title || "Report Details"}
          </h1>
          <p className="text-brand-slate dark:text-slate-400 text-sm">
            {report.clientName && `${report.clientName} • `}
            {report.propertyAddress}
            {report.propertyPostcode && ` • ${report.propertyPostcode}`}
          </p>
        </div>
      </div>

      <ReportDetailHonestyPanel report={report} />

      {/* Weakness check — reviewed ahead of export/handoff (RA-5041 UI) */}
      {reportId && (
        <WeaknessFindingsPanel
          reportId={reportId}
          acknowledged={p0Acknowledged}
          onGateChange={setWeaknessGate}
          onRunStart={() => setP0Acknowledged(false)}
        />
      )}

      {reportId && (
        <ReportClientSendChecklist
          reportId={reportId}
          reportStatus={report.status}
          inspectionId={
            report?.inspectionId ?? report?.inspection?.id ?? null
          }
          clientEmailHint={clientEmail || report?.clientEmail || null}
          canSend={canEmailClient}
          sending={emailingClient}
          onSend={() => requestExport(handleEmailClient)}
        />
      )}

      {/* Export / handoff actions */}
      <div className="flex items-center gap-2 flex-wrap">
        {!report?.inspection?.id && reportId && report.userId === session?.user?.id && (
          <button
            onClick={() => router.push(`/dashboard/inspections/new?reportId=${encodeURIComponent(reportId)}`)}
            className="px-3 py-2 rounded-lg bg-brand-harbour-700 text-white hover:bg-brand-harbour-600 text-sm"
          >
            Create inspection job
          </button>
        )}
        {/* Download IICRC PDF */}
        <button
          onClick={() => requestExport(handleDownloadPDF)}
          title={pdfButtonTitle(
            reportStandard({
              hazardType: report?.hazardType,
              claimType: report?.inspection?.claimType,
            }),
          )}
          className="flex items-center gap-2 px-3 py-2 bg-brand-cream dark:bg-slate-700 text-brand-navy dark:text-slate-200 rounded-lg font-medium hover:bg-slate-600 transition-colors text-sm"
        >
          <Download size={16} />
          PDF Report
        </button>

        {/* Generate insurer link */}
        <button
          onClick={() => requestExport(handleShareWithInsurer)}
          disabled={sharingInsurer}
          title="Generate a 30-day insurer share link and copy to clipboard"
          className="flex items-center gap-2 px-3 py-2 bg-violet-600 text-white rounded-lg font-medium hover:bg-violet-500 disabled:opacity-60 transition-colors text-sm"
        >
          {sharingInsurer ? (
            <Loader2 size={16} className="animate-spin" />
          ) : insurerLinkCopied ? (
            <Check size={16} />
          ) : (
            <Share2 size={16} />
          )}
          {insurerLinkCopied ? "Link Copied" : "Generate Insurer Link"}
        </button>

        {/* RA-7632: email the finished report to the client */}
        <button
          onClick={() => requestExport(handleEmailClient)}
          disabled={!canEmailClient || emailingClient}
          title={emailClientTitle}
          className="flex items-center gap-2 px-3 py-2 bg-brand-harbour-600 text-white rounded-lg font-medium hover:bg-brand-harbour-500 disabled:opacity-60 disabled:cursor-not-allowed transition-colors text-sm"
        >
          {emailingClient ? (
            <Loader2 size={16} className="animate-spin" />
          ) : (
            <Mail size={16} />
          )}
          Email report to client
        </button>

        <StartClaimProgressButton
          reportId={reportId!}
          inspectionId={report?.inspectionId ?? report?.inspection?.id ?? null}
          className="flex items-center gap-2 px-4 py-2 bg-emerald-700 text-white rounded-lg font-medium hover:bg-emerald-600 transition-colors text-sm disabled:opacity-60"
        />
        <button
          onClick={() =>
            router.push(
              `/dashboard/restoration-documents/invoice/new?reportId=${reportId}`,
            )
          }
          className="flex items-center gap-2 px-4 py-2 bg-teal-600 text-white rounded-lg font-medium hover:bg-teal-700 transition-colors"
        >
          <Receipt size={18} />
          Restoration Invoice
        </button>
        {/* RA-8899: the interview flow has no Trauma / Biohazard interview. */}
        {claimProfile.interviewJobType !== null && (
          <button
            onClick={() => {
              const jobType =
                report.hazardType === "Fire"
                  ? "FIRE_DAMAGE"
                  : report.hazardType === "Storm"
                    ? "STORM_DAMAGE"
                    : report.hazardType === "Mould"
                      ? "MOULD_REMEDIATION"
                      : "WATER_DAMAGE";
              const params = new URLSearchParams({ reportId: reportId! });
              if (jobType) params.set("jobType", jobType);
              if (report.propertyPostcode)
                params.set("postcode", report.propertyPostcode);
              router.push(`/dashboard/interviews/new?${params.toString()}`);
            }}
            className="flex items-center gap-2 px-4 py-2 bg-gradient-to-r from-blue-600 to-brand-harbour-600 text-white rounded-lg font-medium hover:shadow-lg hover:shadow-blue-500/50 hover:scale-[1.02] active:scale-[0.98] transition-all duration-200"
          >
            <MessageSquare size={18} />
            Start Interview
          </button>
        )}
        {/* RA-8081: report pages that had no link anywhere */}
        <Link
          href={`/dashboard/reports/${reportId}/preview`}
          className="flex items-center gap-2 px-3 py-2 bg-brand-cream dark:bg-slate-700 text-brand-navy dark:text-slate-200 rounded-lg font-medium hover:bg-slate-600 transition-colors text-sm"
        >
          Preview
        </Link>
        <Link
          href={`/dashboard/reports/${reportId}/share`}
          className="flex items-center gap-2 px-3 py-2 bg-brand-cream dark:bg-slate-700 text-brand-navy dark:text-slate-200 rounded-lg font-medium hover:bg-slate-600 transition-colors text-sm"
        >
          Share settings
        </Link>
      </div>

      {/* RA-5041 UI: block export/handoff on an unacknowledged P0 hard-stop —
          advisory route, human-decided override, never a silent disable. */}
      <AlertDialog
        open={pendingExportAction !== null}
        onOpenChange={(open) => {
          if (!open) setPendingExportAction(null);
        }}
      >
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Unresolved P0 weakness flags</AlertDialogTitle>
            <AlertDialogDescription>
              {weaknessGate.p0Count} red-line finding
              {weaknessGate.p0Count === 1 ? "" : "s"} from the weakness check
              {weaknessGate.p0Count === 1 ? " is" : " are"} still unresolved.
              Exporting now hands the report off with an unacknowledged hard
              stop.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>Cancel</AlertDialogCancel>
            <AlertDialogAction
              onClick={() => {
                setP0Acknowledged(true);
                pendingExportAction?.();
                setPendingExportAction(null);
              }}
            >
              Export anyway — P0 flags acknowledged
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>

      {/* Tabs */}
      <div className="border-b border-brand-mist dark:border-slate-700">
        <nav className="flex gap-4">
          <button
            onClick={() => setActiveTab("inspection")}
            className={`px-4 py-3 border-b-2 transition-colors flex items-center gap-2 ${
              activeTab === "inspection"
                ? "border-brand-harbour-500 text-brand-harbour-700 dark:text-brand-harbour-400"
                : "border-transparent text-brand-slate dark:text-slate-400 hover:text-brand-slate dark:hover:text-slate-300"
            }`}
          >
            <FileText size={18} />
            Inspection Report
          </button>
          <button
            onClick={() => setActiveTab("scope")}
            className={`px-4 py-3 border-b-2 transition-colors flex items-center gap-2 ${
              activeTab === "scope"
                ? "border-brand-harbour-500 text-brand-harbour-700 dark:text-brand-harbour-400"
                : "border-transparent text-brand-slate dark:text-slate-400 hover:text-brand-slate dark:hover:text-slate-300"
            }`}
          >
            <ClipboardList size={18} />
            Scope of Works
          </button>
          <button
            onClick={() => setActiveTab("cost")}
            className={`px-4 py-3 border-b-2 transition-colors flex items-center gap-2 ${
              activeTab === "cost"
                ? "border-brand-harbour-500 text-brand-harbour-700 dark:text-brand-harbour-400"
                : "border-transparent text-brand-slate dark:text-slate-400 hover:text-brand-slate dark:hover:text-slate-300"
            }`}
          >
            <DollarSign size={18} />
            Cost Estimation
          </button>
          <button
            onClick={() => setActiveTab("authority")}
            className={`px-4 py-3 border-b-2 transition-colors flex items-center gap-2 ${
              activeTab === "authority"
                ? "border-brand-harbour-500 text-brand-harbour-700 dark:text-brand-harbour-400"
                : "border-transparent text-brand-slate dark:text-slate-400 hover:text-brand-slate dark:hover:text-slate-300"
            }`}
          >
            <FileSignature size={18} />
            Authority Forms
          </button>
          <button
            onClick={() => setActiveTab("approvals")}
            className={`px-4 py-3 border-b-2 transition-colors flex items-center gap-2 ${
              activeTab === "approvals"
                ? "border-brand-harbour-500 text-brand-harbour-700 dark:text-brand-harbour-400"
                : "border-transparent text-brand-slate dark:text-slate-400 hover:text-brand-slate dark:hover:text-slate-300"
            }`}
          >
            <CheckSquare size={18} />
            Approvals
          </button>
          <button
            onClick={() => setActiveTab("package")}
            className={`px-4 py-3 border-b-2 transition-colors flex items-center gap-2 ${
              activeTab === "package"
                ? "border-brand-harbour-500 text-brand-harbour-700 dark:text-brand-harbour-400"
                : "border-transparent text-brand-slate dark:text-slate-400 hover:text-brand-slate dark:hover:text-slate-300"
            }`}
          >
            <FileText size={18} />
            Client Package
          </button>
        </nav>
      </div>

      {/* Tab Content */}
      <div className="min-h-[400px]">
        {activeTab === "inspection" &&
          (writersNotice ? (
            <WritersUnavailable notice={writersNotice} />
          ) : (
            <InspectionReportViewer
              reportId={reportId!}
              onReportGenerated={refreshReport}
            />
          ))}
        {activeTab === "scope" &&
          (writersNotice ? (
            <WritersUnavailable notice={writersNotice} />
          ) : (
            <ScopeOfWorksViewer
              reportId={reportId!}
              onScopeGenerated={refreshReport}
            />
          ))}
        {activeTab === "cost" &&
          (writersNotice ? (
            <WritersUnavailable notice={writersNotice} />
          ) : (
            <CostEstimationViewer
              reportId={reportId!}
              onEstimationGenerated={refreshReport}
            />
          ))}
        {activeTab === "authority" && (
          <AuthorityFormsViewer reportId={reportId!} />
        )}
        {activeTab === "approvals" && <ApprovalPanel reportId={reportId!} />}
        {/* RA-7003: both client-package surfaces were built + tested but had
            no UI entry anywhere in the app. */}
        {activeTab === "package" && (
          <div className="space-y-6">
            <ClientSummaryWidget reportId={reportId!} />
            <DocumentExportPackage reportId={reportId!} />
          </div>
        )}
      </div>
    </div>
  );
}

function WritersUnavailable({ notice }: { notice: string }) {
  return (
    <p
      role="status"
      className="rounded-lg border border-brand-mist p-6 text-brand-slate dark:border-slate-700 dark:text-slate-300"
    >
      {notice}
    </p>
  );
}
