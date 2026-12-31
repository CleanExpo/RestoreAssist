"use client";

import React, { useState, useCallback, useEffect, useMemo } from "react";
import { useSearchParams, useRouter } from "next/navigation";
import toast from "react-hot-toast";
import { Alert, AlertDescription } from "@/components/ui/alert";
import {
  AlertCircle,
  CheckCircle2,
  Cloud,
  CloudOff,
  Loader2,
} from "lucide-react";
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
import {
  GuidedInterviewPanel,
  InterviewQuestionAnswerSummary,
  InterviewValidationPanel,
} from "@/components/forms/guided-interview";
import type { InterviewQuestionAnswer } from "@/components/forms/guided-interview";
import {
  clearLocalSnapshot,
  useInterviewAutosave,
  type AutosaveStatus,
} from "@/lib/interview/use-interview-autosave";
import { answerText } from "@/lib/interview/answer-value";
import { apiErrorMessage } from "@/lib/api-error-message";

/**
 * Guided Interview Page
 * Conduct interview and review question & answer summary (no auto-population).
 * Route: /dashboard/forms/interview?formTemplateId=<id>&reportId=<id>&sessionId=<id>
 * View-only summary: ?sessionId=<id> (no formTemplateId) shows completed interview Q&A.
 */
export default function InterviewPage() {
  const rawSearchParams = useSearchParams();
  const searchParams = useMemo(
    () => rawSearchParams ?? new URLSearchParams(),
    [rawSearchParams],
  );
  const router = useRouter();
  const formTemplateId = searchParams.get("formTemplateId") || "";
  const reportId = searchParams.get("reportId");
  const jobType = searchParams.get("jobType") || "WATER_DAMAGE";
  const postcode = searchParams.get("postcode") || undefined;
  const experienceLevel = searchParams.get("experienceLevel") || undefined;
  const sessionId = searchParams.get("sessionId") || undefined;

  const [interviewStatus, setInterviewStatus] = useState<
    "in_progress" | "completed" | "error" | "loading"
  >("in_progress");
  const [questionsAndAnswers, setQuestionsAndAnswers] = useState<
    InterviewQuestionAnswer[] | null
  >(null);
  // The report the interview is saved with. The link can name another, or none.
  const [savedReportId, setSavedReportId] = useState<string | null | undefined>();

  // RA-1213: debounced autosave + status indicator for in-progress interviews.
  const autosave = useInterviewAutosave();
  const handleAnswersChange = useCallback(
    (payload: { sessionId: string; answers: InterviewQuestionAnswer[] }) => {
      autosave.enqueue(payload.sessionId, payload.answers);
    },
    [autosave],
  );

  // View-only summary: when opened with sessionId only (e.g. from reports "View summary")
  const viewOnly = Boolean(sessionId) && !formTemplateId;
  const loadSummary = useCallback(
    async (isCurrent: () => boolean = () => true) => {
      setInterviewStatus("loading");
      try {
        const res = await fetch(`/api/interviews/${sessionId}`);
        if (!isCurrent()) return;
        if (!res.ok) {
          setInterviewStatus("error");
          return;
        }
        const { session } = await res.json();
        if (!isCurrent()) return;
        if (session?.status !== "COMPLETED") {
          router.push("/dashboard/reports");
          return;
        }
        setQuestionsAndAnswers(session.responses ?? []);
        setSavedReportId(session.reportId ?? null);
        setInterviewStatus("completed");
      } catch {
        if (isCurrent()) setInterviewStatus("error");
      }
    },
    [sessionId, router],
  );
  useEffect(() => {
    if (!viewOnly) return;
    let current = true;
    void loadSummary(() => current);
    return () => {
      current = false;
    };
  }, [viewOnly, loadSummary]);

  // Whether the interview just answered has been marked finished.
  const [finishing, setFinishing] = useState<
    | { state: "saving" | "saved" }
    | { state: "failed" | "unread"; sessionId: string; why: string }
  >({ state: "saved" });
  const finishInterview = useCallback(async (id: string) => {
    setFinishing({ state: "saving" });
    let why = "Check your connection, then try again.";
    let finished = false;
    try {
      const res = await fetch(`/api/interviews/${id}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ status: "COMPLETED" }),
      });
      if (res.ok) {
        // RA-1213: interview submitted, discard local autosave snapshot.
        clearLocalSnapshot(id);
        finished = true;
        // Another page can have corrected an answer this one never saw.
        const saved = await fetch(`/api/interviews/${id}`);
        const { session } = saved.ok ? await saved.json() : { session: null };
        if (session?.responses) {
          setQuestionsAndAnswers(session.responses);
          setSavedReportId(session.reportId ?? null);
          setFinishing({ state: "saved" });
          return;
        }
      } else {
        why = apiErrorMessage(await res.json().catch(() => null)) ?? why;
      }
    } catch {
      // Said below, with a way to try again. This device keeps its copy.
    }
    setFinishing({ state: finished ? "unread" : "failed", sessionId: id, why });
  }, []);

  const handleInterviewComplete = useCallback(
    async (qa: InterviewQuestionAnswer[], id: string) => {
      setQuestionsAndAnswers(qa);
      setInterviewStatus("completed");
      await finishInterview(id);
    },
    [finishInterview],
  );

  const [showCancelDialog, setShowCancelDialog] = useState(false);

  const handleCancel = useCallback(() => {
    setShowCancelDialog(true);
  }, []);

  const confirmCancel = useCallback(() => {
    setShowCancelDialog(false);
    router.back();
  }, [router]);

  const handleBackToReports = useCallback(() => {
    router.push("/dashboard/reports");
  }, [router]);

  const handleGoToReport = useCallback(
    (id: string) => {
      router.push(`/dashboard/reports/${id}`);
    },
    [router],
  );

  const linkedReportId = savedReportId === undefined ? reportId || null : savedReportId;
  const handleExportSummary = useCallback(() => {
    if (!questionsAndAnswers) return;
    try {
      const exportData = {
        interviewSummary: questionsAndAnswers.map((qa) => ({
          question: qa.questionText,
          answer: answerText(qa.questionId, qa.answer),
        })),
        timestamp: new Date().toISOString(),
        reportId: linkedReportId,
      };
      const blob = new Blob([JSON.stringify(exportData, null, 2)], {
        type: "application/json",
      });
      const url = URL.createObjectURL(blob);
      const link = document.createElement("a");
      link.href = url;
      link.download = `interview-summary-${Date.now()}.json`;
      document.body.appendChild(link);
      link.click();
      document.body.removeChild(link);
      URL.revokeObjectURL(url);
    } catch (error) {
      console.error("Error exporting summary:", error);
      toast.error(
        `Export failed: ${error instanceof Error ? error.message : "Unknown error"}`,
      );
    }
  }, [questionsAndAnswers, linkedReportId]);

  const handleSkipInterview = useCallback(() => {
    if (reportId) {
      router.push(`/dashboard/reports/${reportId}`);
    } else {
      router.push("/dashboard/reports");
    }
  }, [reportId, router]);

  if (!formTemplateId && !sessionId) {
    return (
      <div className="py-8">
        <Alert variant="destructive">
          <AlertCircle className="h-4 w-4" />
          <AlertDescription>
            Form template ID is required to start an interview.
          </AlertDescription>
        </Alert>
      </div>
    );
  }

  return (
    <div className="min-h-screen h-full w-full flex flex-col bg-white dark:bg-slate-900">
      <div className="px-6 pt-6 pb-4 border-b border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900">
        <h1 className="text-3xl font-bold text-slate-900 dark:text-white">
          Guided Interview
        </h1>
        <p className="mt-2 text-slate-600 dark:text-slate-400">
          Answer questions to capture details for this report
        </p>
        {linkedReportId && (
          <p className="mt-1 text-sm text-slate-500 dark:text-slate-500">
            Linked to Report: <span className="font-medium">{linkedReportId}</span>
          </p>
        )}
        {interviewStatus === "in_progress" && (
          <AutosaveIndicator
            status={autosave.status}
            lastSavedAt={autosave.lastSavedAt}
          />
        )}
      </div>

      {interviewStatus === "in_progress" && (
        <div className="flex-1 flex flex-col overflow-hidden">
          <div className="flex-1 overflow-y-auto px-6 py-6">
            <div className="max-w-9xl mx-auto">
              <GuidedInterviewPanel
                formTemplateId={formTemplateId}
                jobType={jobType}
                postcode={postcode}
                experienceLevel={
                  experienceLevel as
                    | "novice"
                    | "experienced"
                    | "expert"
                    | undefined
                }
                sessionId={sessionId}
                reportId={reportId || undefined}
                onComplete={handleInterviewComplete}
                onCancel={handleCancel}
                showAutoPopulatedFields={false}
                onAnswersChange={handleAnswersChange}
              />
            </div>
          </div>
          <div className="px-6 py-4 border-t border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900">
            <div className="max-w-9xl mx-auto flex justify-center">
              <button
                type="button"
                onClick={handleSkipInterview}
                className="text-sm text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-white underline"
              >
                Skip interview
              </button>
            </div>
          </div>
        </div>
      )}

      {interviewStatus === "completed" && questionsAndAnswers && (
        <div className="flex-1 overflow-y-auto px-6 py-6">
          <div className="max-w-9xl mx-auto space-y-6">
            {finishing.state === "saved" && (
              <Alert className="border-green-200 dark:border-green-800 bg-green-50 dark:bg-green-900/20">
                <CheckCircle2 className="h-4 w-4 text-success" />
                <AlertDescription className="text-success">
                  <strong>Interview completed.</strong> Review your answers below.
                </AlertDescription>
              </Alert>
            )}
            {finishing.state === "saving" && (
              <Alert>
                <Loader2 className="h-4 w-4 animate-spin" />
                <AlertDescription>Finishing your interview…</AlertDescription>
              </Alert>
            )}
            {finishing.state === "unread" && (
              <Alert variant="destructive">
                <AlertCircle className="h-4 w-4" />
                <AlertDescription>
                  <strong>Interview completed.</strong> The answers below are the
                  ones this page has. The saved ones could not be read, so there
                  is nothing to download yet. {finishing.why}{" "}
                  <button
                    type="button"
                    className="underline"
                    onClick={() => void finishInterview(finishing.sessionId)}
                  >
                    Try again
                  </button>
                </AlertDescription>
              </Alert>
            )}
            {finishing.state === "failed" && (
              <Alert variant="destructive">
                <AlertCircle className="h-4 w-4" />
                <AlertDescription>
                  <strong>This interview is not finished yet.</strong> Your
                  answers are saved. {finishing.why}{" "}
                  <button
                    type="button"
                    className="underline"
                    onClick={() => void finishInterview(finishing.sessionId)}
                  >
                    Try again
                  </button>
                </AlertDescription>
              </Alert>
            )}
            {sessionId && (
              <InterviewValidationPanel
                sessionId={sessionId}
                questionsAndAnswers={questionsAndAnswers}
              />
            )}
            <InterviewQuestionAnswerSummary
              questionsAndAnswers={questionsAndAnswers}
              onBackToReports={handleBackToReports}
              onGoToReport={linkedReportId ? handleGoToReport : undefined}
              onExport={finishing.state === "saved" ? handleExportSummary : undefined}
              reportId={linkedReportId}
            />
          </div>
        </div>
      )}

      {interviewStatus === "loading" && (
        <div className="flex-1 flex items-center justify-center px-6 py-6">
          <div className="flex flex-col items-center gap-3">
            <Loader2 className="h-8 w-8 animate-spin text-brand-harbour-500" />
            <p className="text-sm text-slate-600 dark:text-slate-400">
              Loading interview summary...
            </p>
          </div>
        </div>
      )}

      {interviewStatus === "error" && (
        <div className="flex-1 flex items-center justify-center px-6 py-6">
          <div className="max-w-9xl w-full space-y-4">
            <div className="rounded-lg border border-red-500/30 bg-red-500/10 px-4 py-3 text-sm text-red-700 dark:text-red-300">
              Failed to load interview summary.
              {viewOnly && (
                <button
                  type="button"
                  className="ml-3 underline"
                  onClick={() => void loadSummary()}
                >
                  Retry
                </button>
              )}
            </div>
            <p className="text-sm text-slate-600 dark:text-slate-400">
              <button
                type="button"
                className="underline"
                onClick={handleBackToReports}
              >
                Back to reports
              </button>
            </p>
          </div>
        </div>
      )}
      <AlertDialog open={showCancelDialog} onOpenChange={setShowCancelDialog}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Cancel interview?</AlertDialogTitle>
            <AlertDialogDescription>
              The answers you have saved are kept. You can carry on later from
              Interviews.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>Keep going</AlertDialogCancel>
            <AlertDialogAction
              onClick={confirmCancel}
              className="bg-destructive text-white hover:bg-destructive/90"
            >
              Yes, cancel interview
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </div>
  );
}

/**
 * RA-1213: autosave status badge rendered in the interview header.
 * Three states per ticket: "Saving…" / "All changes saved" / "Failed to save — retrying".
 */
function AutosaveIndicator({
  status,
  lastSavedAt,
}: {
  status: AutosaveStatus;
  lastSavedAt: Date | null;
}) {
  if (status === "idle") return null;

  if (status === "saving") {
    return (
      <p
        className="mt-2 inline-flex items-center gap-1.5 text-xs text-slate-500 dark:text-slate-400"
        role="status"
        aria-live="polite"
      >
        <Loader2 className="h-3.5 w-3.5 animate-spin" aria-hidden="true" />
        Saving…
      </p>
    );
  }

  if (status === "saved") {
    const time = lastSavedAt ? lastSavedAt.toLocaleTimeString() : null;
    return (
      <p
        className="mt-2 inline-flex items-center gap-1.5 text-xs text-success"
        role="status"
        aria-live="polite"
      >
        <Cloud className="h-3.5 w-3.5" aria-hidden="true" />
        All changes saved{time ? ` · ${time}` : ""}
      </p>
    );
  }

  // error / retrying
  return (
    <p
      className="mt-2 inline-flex items-center gap-1.5 text-xs text-amber-700 dark:text-amber-400"
      role="status"
      aria-live="polite"
    >
      <CloudOff className="h-3.5 w-3.5" aria-hidden="true" />
      Failed to save — retrying
    </p>
  );
}
