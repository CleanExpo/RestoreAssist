"use client";

import { useEffect, useRef, useState, use } from "react";
import { useRouter } from "next/navigation";
import {
  getStoredClientSession,
  portalFetch,
} from "@/lib/portal/client-session";
import { ClientPortalAccountLayout } from "@/components/portal/ClientPortalAccountLayout";
import { clientPortalPanelPadding } from "@/lib/portal/client-portal-theme";
import {
  ArrowLeft,
  FileText,
  MapPin,
  Calendar,
  CheckCircle,
  XCircle,
  Clock,
  AlertCircle,
  Download,
  Loader2,
} from "lucide-react";
import Link from "next/link";
import toast from "react-hot-toast";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Label } from "@/components/ui/label";
import { PortalApprovalAction } from "@/components/portal/PortalApprovalAction";
import { ScopeWork } from "@/components/portal/ScopeWork";
import { ClientPriceSummary } from "@/components/portal/ClientPriceSummary";
import type { ClientPrice } from "@/lib/portal/client-price";
import { portalApprovalState } from "@/lib/portal/approval-state";
import { apiErrorMessage } from "@/lib/api-error-message";

interface Report {
  id: string;
  title: string;
  description: string | null;
  status: string;
  propertyAddress: string;
  hazardType: string;
  createdAt: string;
  updatedAt: string;
  completionDate: string | null;
  client: {
    name: string;
    email: string;
    phone: string | null;
  };
  user: {
    name: string | null;
    businessName: string | null;
    businessPhone: string | null;
    businessEmail: string | null;
  };
  approvals: Array<{
    id: string;
    approvalType: string;
    status: string;
    requestedAt: string;
    respondedAt: string | null;
    clientComments: string | null;
    price?: ClientPrice | null;
    /** The work a scope request is about. */
    work?: string[] | null;
    open: boolean;
  }>;
}

type AnswerDraft = {
  request: Report["approvals"][number];
  status: "" | "APPROVED" | "REJECTED" | "CHANGES_REQUESTED";
  comments: string;
  /** Sent as the Idempotency-Key. */
  key: string;
};

const signedInAs = () => getStoredClientSession()?.clientId ?? "";

/**
 * A note the client wrote that couldn't be sent, kept in this tab so signing in
 * again or a changed request doesn't lose it. Their decision is never kept. It
 * is kept under the client who wrote it, so the next one here never sees it.
 */
const notesInMemory = new Map<string, string>();
const unsentNote = (clientId: string, reportId: string, approvalType: string) => {
  const key = `ra_portal_note:${clientId}:${reportId}:${approvalType}`;
  const attempt = <T,>(step: () => T) => {
    try {
      return step();
    } catch {
      return null; // storage is blocked or full in this browser
    }
  };
  return {
    keep: (note: string) => {
      if (!note) return;
      notesInMemory.set(key, note);
      attempt(() => sessionStorage.setItem(key, note));
    },
    take: () => {
      const note = notesInMemory.get(key) ?? attempt(() => sessionStorage.getItem(key)) ?? "";
      notesInMemory.delete(key);
      attempt(() => sessionStorage.removeItem(key));
      return note;
    },
  };
};

export default function PortalReportDetail({
  params,
}: {
  params: Promise<{ id: string }>;
}) {
  const { id } = use(params);
  const router = useRouter();
  const [report, setReport] = useState<Report | null>(null);
  const [loading, setLoading] = useState(true);
  // The one request being answered, exactly as it was when it was opened. A
  // refresh never changes it, and nothing carries over to the next one.
  const [draft, setDraft] = useState<AnswerDraft | null>(null);
  const [submitting, setSubmitting] = useState(false);
  /** The page may be out of date, so nothing can be answered from it. */
  const [stale, setStale] = useState(false);
  const newestLoad = useRef(0);
  const [downloadingPdf, setDownloadingPdf] = useState(false);

  useEffect(() => {
    if (!getStoredClientSession()) {
      router.push("/portal/login");
      return;
    }
    fetchReport();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [router]);

  const fetchReport = async () => {
    const load = ++newestLoad.current;
    try {
      const response = await portalFetch(`/api/portal/reports/${id}`);
      if (load !== newestLoad.current) return; // a newer one is on its way
      if (!response.ok) {
        if (response.status === 401) {
          router.push("/portal/login");
          return;
        }
        if (response.status === 404) {
          toast.error("Report not found");
          router.push("/portal");
          return;
        }
        throw new Error("Failed to fetch report");
      }
      const data = await response.json();
      if (load !== newestLoad.current) return;
      setReport(data.report);
      setStale(false);
    } catch (error) {
      if (load !== newestLoad.current) return;
      console.error("Error fetching report:", error);
      toast.error("Failed to load report");
    } finally {
      if (load === newestLoad.current) setLoading(false);
    }
  };

  const approvals = report?.approvals ?? [];
  const scopeState = portalApprovalState(approvals, "SCOPE_OF_WORK");
  const costState = portalApprovalState(approvals, "COST_ESTIMATE");
  const scopeApproval =
    scopeState.kind === "answered" ? scopeState.approval : undefined;
  const costApproval =
    costState.kind === "answered" ? costState.approval : undefined;

  const costRequest =
    costState.kind === "requested" ? costState.approval : undefined;

  const openRequest = (state: typeof scopeState) => {
    if (state.kind !== "requested") return;
    setDraft({
      request: state.approval,
      status: "",
      comments: unsentNote(signedInAs(), id, state.approval.approvalType).take(),
      key: crypto.randomUUID(),
    });
  };
  // A changed answer is a new submission; the same one sent again is a retry.
  const editDraft = (change: Partial<Pick<AnswerDraft, "status" | "comments">>) =>
    setDraft((d) => d && { ...d, ...change, key: crypto.randomUUID() });

  const handleSubmitApproval = async () => {
    if (!draft?.status) return;
    const { request, status, comments, key } = draft;
    // Read first: a refusal signs them out.
    const note = unsentNote(signedInAs(), id, request.approvalType);

    setSubmitting(true);

    try {
      const response = await portalFetch(
        `/api/portal/reports/${id}/approvals`,
        {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "Idempotency-Key": key,
          },
          body: JSON.stringify({
            approvalType: request.approvalType,
            // The request on screen, so an answer to an older one is refused.
            approvalId: request.id,
            status,
            clientComments: comments || null,
          }),
        },
      );

      if (response.status === 401) {
        note.keep(comments);
        toast.error("Please sign in again to send your answer");
        router.push("/portal/login");
        return;
      }
      if (response.status === 409) {
        if (response.headers.get("Retry-After")) {
          // The first try is still being saved, so the form stays as it is.
          toast.error("Your answer is still being sent. Try again in a moment");
          return;
        }
        toast.error(
          apiErrorMessage(await response.json().catch(() => null)) ||
            "Failed to submit approval",
        );
        note.keep(comments);
        setDraft(null);
        setStale(true);
        void fetchReport(); // Show what is being asked now
        return;
      }
      if (!response.ok) throw new Error("Failed to submit approval");

      toast.success("Your answer has been sent");
      if (response.headers.get("Idempotent-Replayed")) {
        // The first try did arrive. What was asked may have changed since, so
        // only a fresh copy says where it stands.
        setDraft(null);
        setStale(true);
        void fetchReport();
        return;
      }
      // Shown straight away, so a slow or failed refresh can't ask again.
      setReport(
        (current) =>
          current && {
            ...current,
            approvals: current.approvals.map((a) =>
              a.id === request.id
                ? { ...a, status, clientComments: comments || null, open: false }
                : a,
            ),
          },
      );
      setDraft(null);
      void fetchReport();
    } catch (error) {
      console.error("Error submitting approval:", error);
      toast.error("Your answer may not have been sent. Try again");
    } finally {
      setSubmitting(false);
    }
  };

  const handleDownloadPdf = async () => {
    if (!report) return;
    setDownloadingPdf(true);
    try {
      const res = await portalFetch(
        `/api/portal/reports/${report.id}/download`,
      );
      if (!res.ok) throw new Error("Download failed");

      const contentType = res.headers.get("content-type") ?? "";

      if (contentType.includes("json")) {
        const data = await res.json();
        if (data.url) {
          window.open(data.url, "_blank");
          return;
        }
        throw new Error(apiErrorMessage(data) || "Download failed");
      }

      const blob = await res.blob();
      const url = URL.createObjectURL(blob);
      const a = document.createElement("a");
      a.href = url;
      a.download = `report-${report.id}.pdf`;
      document.body.appendChild(a);
      a.click();
      a.remove();
      URL.revokeObjectURL(url);
    } catch (err) {
      console.error("PDF download failed:", err);
      toast.error("Failed to download PDF");
    } finally {
      setDownloadingPdf(false);
    }
  };

  const getStatusBadge = (status: string) => {
    const config = {
      APPROVED: {
        bg: "bg-green-100",
        text: "text-success",
        icon: <CheckCircle size={16} />,
      },
      REJECTED: {
        bg: "bg-red-100",
        text: "text-destructive",
        icon: <XCircle size={16} />,
      },
      CHANGES_REQUESTED: {
        bg: "bg-orange-100",
        text: "text-orange-700",
        icon: <AlertCircle size={16} />,
      },
      PENDING: {
        bg: "bg-yellow-100",
        text: "text-yellow-700",
        icon: <Clock size={16} />,
      },
    };
    return config[status as keyof typeof config] || config.PENDING;
  };

  if (loading) {
    return (
      <ClientPortalAccountLayout>
        <div className="py-16 text-center">
          <div className="mx-auto mb-4 h-12 w-12 animate-spin rounded-full border-2 border-brand-harbour-500/30 border-t-brand-harbour-400" />
          <p className="text-slate-400">Loading report…</p>
        </div>
      </ClientPortalAccountLayout>
    );
  }

  if (!report) {
    return (
      <ClientPortalAccountLayout>
        <div className="py-16 text-center">
          <p className="text-slate-400">Report not found</p>
          <Link
            href="/portal"
            className="mt-4 inline-block text-brand-harbour-400/90 hover:underline"
          >
            Back to reports
          </Link>
        </div>
      </ClientPortalAccountLayout>
    );
  }

  const contractorName =
    report.user.businessName || report.user.name || "Your Contractor";

  return (
    <ClientPortalAccountLayout>
        <Link
          href="/portal"
          className="mb-6 inline-flex min-h-11 items-center gap-2 text-brand-harbour-400/90 hover:underline"
        >
          <ArrowLeft size={18} />
          Back to Reports
        </Link>

        <div className={`${clientPortalPanelPadding} mb-6`}>
          <div className="flex items-start justify-between mb-4">
            <h1 className="text-3xl font-bold text-white">
              {report.title}
            </h1>
            <div className="flex items-center gap-3">
              <div
                className={`px-3 py-1 rounded-full text-xs font-medium ${getStatusBadge(report.status).bg} ${getStatusBadge(report.status).text}`}
              >
                {report.status}
              </div>
              {report.status !== "DRAFT" && (
                <button
                  onClick={handleDownloadPdf}
                  disabled={downloadingPdf}
                  className="flex min-h-11 items-center gap-2 px-4 py-2 rounded-lg bg-slate-700 hover:bg-slate-600 text-white text-sm font-medium disabled:opacity-50 transition-colors"
                >
                  {downloadingPdf ? (
                    <>
                      <Loader2 className="h-4 w-4 animate-spin" />
                      Generating...
                    </>
                  ) : (
                    <>
                      <Download className="h-4 w-4" />
                      Download PDF
                    </>
                  )}
                </button>
              )}
            </div>
          </div>

          {report.description && (
            <p className="mb-6 text-slate-400">{report.description}</p>
          )}

          <div className="grid md:grid-cols-2 gap-6">
            <div className="space-y-4">
              <div className="flex items-start gap-3">
                <MapPin className="mt-1 text-brand-harbour-400/80" size={20} />
                <div>
                  <p className="text-sm font-medium text-slate-300">
                    Property Address
                  </p>
                  <p className="text-slate-400">{report.propertyAddress}</p>
                </div>
              </div>

              <div className="flex items-start gap-3">
                <FileText className="mt-1 text-brand-harbour-400/80" size={20} />
                <div>
                  <p className="text-sm font-medium text-slate-300">
                    Hazard Type
                  </p>
                  <p className="text-slate-400">{report.hazardType}</p>
                </div>
              </div>
            </div>

            <div className="space-y-4">
              <div className="flex items-start gap-3">
                <Calendar className="mt-1 text-brand-harbour-400/80" size={20} />
                <div>
                  <p className="text-sm font-medium text-slate-300">
                    Report Created
                  </p>
                  <p className="text-slate-400">
                    {new Date(report.createdAt).toLocaleDateString("en-AU", {
                      year: "numeric",
                      month: "long",
                      day: "numeric",
                    })}
                  </p>
                </div>
              </div>

              {report.completionDate && (
                <div className="flex items-start gap-3">
                  <CheckCircle className="mt-1 text-brand-harbour-400/80" size={20} />
                  <div>
                    <p className="text-sm font-medium text-slate-300">
                      Completion Date
                    </p>
                    <p className="text-slate-400">
                      {new Date(report.completionDate).toLocaleDateString(
                        "en-AU",
                        {
                          year: "numeric",
                          month: "long",
                          day: "numeric",
                        },
                      )}
                    </p>
                  </div>
                </div>
              )}
            </div>
          </div>
        </div>

        {/* Approval Section */}
        <div className={`${clientPortalPanelPadding} mb-6`}>
          <h2 className="mb-4 text-xl font-bold text-white">
            Approvals Required
          </h2>

          <div className="space-y-4">
            {/* Scope of Work Approval */}
            {stale && (
              <p role="status" className="text-sm text-yellow-300">
                Checking what is being asked now.{" "}
                <button
                  type="button"
                  onClick={() => void fetchReport()}
                  className="min-h-11 underline"
                >
                  Try again
                </button>
              </p>
            )}
            <div className="rounded-lg border border-white/10 bg-slate-950/30 p-4">
              <div className="flex items-center justify-between mb-2">
                <h3 className="font-semibold text-white/90">Scope of Work</h3>
                <PortalApprovalAction
                  state={scopeState}
                  statusIcon={(status) => getStatusBadge(status).icon}
                  onRespond={() => openRequest(scopeState)}
                  disabled={stale}
                />
              </div>
              <p className="text-sm text-slate-400">
                Review and approve the proposed scope of work for this
                restoration project.
              </p>
              <ScopeWork
                work={
                  scopeState.kind === "requested" || scopeState.kind === "answered"
                    ? scopeState.approval.work
                    : undefined
                }
                className="text-slate-300"
              />
              {scopeApproval?.clientComments && (
                <div className="mt-3 p-3 bg-brand-cloud rounded">
                  <p className="text-sm font-medium text-brand-navy mb-1">
                    Your Comments:
                  </p>
                  <p className="text-sm text-brand-slate">
                    {scopeApproval.clientComments}
                  </p>
                </div>
              )}
            </div>

            {/* Cost Estimate Approval */}
            <div className="rounded-lg border border-white/10 bg-slate-950/30 p-4">
              <div className="flex items-center justify-between mb-2">
                <h3 className="font-semibold text-white/90">Cost Estimate</h3>
                <PortalApprovalAction
                  state={costState}
                  statusIcon={(status) => getStatusBadge(status).icon}
                  onRespond={() => openRequest(costState)}
                  disabled={stale}
                />
              </div>
              {(costState.kind === "requested" || costApproval) && (
                <ClientPriceSummary
                  price={(costApproval ?? costRequest)?.price}
                  answered={Boolean(costApproval)}
                  className="text-white/90"
                />
              )}
              {costRequest?.price && (
                <p className="mt-2 text-sm text-slate-400">
                  Review whether you agree to proceed at this price.
                </p>
              )}
              <p className="mt-2 text-xs text-slate-500">
                Ask your contractor for the separate technical evidence report if your insurer needs it.
              </p>
              {costApproval?.clientComments && (
                <div className="mt-3 p-3 bg-brand-cloud rounded">
                  <p className="text-sm font-medium text-brand-navy mb-1">
                    Your Comments:
                  </p>
                  <p className="text-sm text-brand-slate">
                    {costApproval.clientComments}
                  </p>
                </div>
              )}
            </div>
          </div>
        </div>

        {/* Contractor Info */}
        <div className={clientPortalPanelPadding}>
          <h2 className="mb-4 text-xl font-bold text-white">
            Contractor Information
          </h2>
          <div className="space-y-2 text-slate-300">
            <p>
              <span className="font-medium text-slate-400">Company:</span>{" "}
              {contractorName}
            </p>
            {report.user.businessEmail && (
              <p>
                <span className="font-medium">Email:</span>{" "}
                {report.user.businessEmail}
              </p>
            )}
            {report.user.businessPhone && (
              <p>
                <span className="font-medium">Phone:</span>{" "}
                {report.user.businessPhone}
              </p>
            )}
          </div>
        </div>

      <Dialog
        open={draft !== null}
        onOpenChange={(open) => {
          if (!open && !submitting) setDraft(null);
        }}
      >
        <DialogContent className="max-w-md">
          <DialogHeader>
            <DialogTitle className="text-xl text-brand-navy">
              {draft?.request.approvalType === "SCOPE_OF_WORK"
                ? "Scope of Work"
                : "Cost Estimate"}{" "}
              Approval
            </DialogTitle>
            <DialogDescription>
              Record your decision. You can add a note for the restoration
              team before submitting it.
            </DialogDescription>
          </DialogHeader>

          <div className="space-y-4 py-2">
            {draft?.request.approvalType === "SCOPE_OF_WORK" && (
              <ScopeWork work={draft.request.work} className="text-foreground" />
            )}
            {draft?.request.approvalType === "COST_ESTIMATE" && (
              <ClientPriceSummary
                price={draft.request.price}
                className="text-foreground"
              />
            )}
            <div>
              <Label htmlFor="approval-decision" className="mb-2 text-brand-navy">
                Your Decision
              </Label>
              <select
                id="approval-decision"
                value={draft?.status ?? ""}
                disabled={submitting}
                onChange={(e) =>
                  editDraft({ status: e.target.value as AnswerDraft["status"] })
                }
                className="min-h-11 w-full px-4 py-2 border border-brand-slate/30 rounded-lg focus:outline-none focus:ring-2 focus:ring-brand-cta"
              >
                <option value="" disabled>
                  Choose your answer
                </option>
                {(draft?.request.approvalType === "COST_ESTIMATE"
                  ? draft.request.price
                  : draft?.request.work?.length) && (
                  <option value="APPROVED">Approve</option>
                )}
                <option value="REJECTED">Reject</option>
                <option value="CHANGES_REQUESTED">Request Changes</option>
              </select>
            </div>

            <div>
              <Label htmlFor="approval-comments" className="mb-2 text-brand-navy">
                Comments (Optional)
              </Label>
              <textarea
                id="approval-comments"
                value={draft?.comments ?? ""}
                disabled={submitting}
                onChange={(e) => editDraft({ comments: e.target.value })}
                rows={4}
                className="min-h-24 w-full px-4 py-2 border border-brand-slate/30 rounded-lg focus:outline-none focus:ring-2 focus:ring-brand-cta"
                placeholder="Add any comments or feedback..."
              />
            </div>
          </div>

          <DialogFooter className="grid grid-cols-2 gap-3 sm:grid-cols-2">
            <button
              onClick={() => setDraft(null)}
              disabled={submitting}
              className="min-h-11 px-4 py-2 border border-brand-slate/30 text-brand-navy rounded-lg hover:bg-brand-cloud transition-colors disabled:opacity-50"
            >
              Cancel
            </button>
            <button
              onClick={handleSubmitApproval}
              disabled={submitting || !draft?.status}
              className="min-h-11 px-4 py-2 bg-brand-cta text-white rounded-lg hover:bg-brand-cta-hover transition-colors disabled:opacity-50"
            >
              {submitting ? "Submitting..." : "Submit"}
            </button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </ClientPortalAccountLayout>
  );
}
