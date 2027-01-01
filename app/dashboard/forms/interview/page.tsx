"use client";

import React, { useState, useCallback, useEffect, useMemo, useRef } from "react";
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
import { unsavedAnswers } from "@/components/forms/guided-interview/unsaved-answers";
import type { InterviewQuestionAnswer } from "@/components/forms/guided-interview";
import {
  clearLocalSnapshot,
  localSnapshotNow,
  useInterviewAutosave,
  type AutosaveStatus,
} from "@/lib/interview/use-interview-autosave";
import { answerText } from "@/lib/interview/answer-value";
import { apiErrorMessage } from "@/lib/api-error-message";

/** A finished interview, as it is saved. */
interface FinishedInterview {
  responses: InterviewQuestionAnswer[];
  reportId: string | null;
  /** An older one can be finished with questions never answered. */
  unanswered?: number;
}

/** The interview is not there any more, so nothing of it is saved. */
class InterviewGoneError extends Error {}

/** An interview as it is saved, and whether it is finished. */
interface SavedInterview extends FinishedInterview {
  userId: string;
  finished: boolean;
}

/** Null for anything that is not an interview with its answers. */
function asSaved(session: any): SavedInterview | null {
  return Array.isArray(session?.responses)
    ? {
        responses: session.responses,
        reportId: session.reportId ?? null,
        unanswered: session.unanswered,
        userId: session.userId,
        finished: session.status === "COMPLETED",
      }
    : null;
}

/** Rejects when it could not be read, which says nothing of whether it is finished. */
async function readSaved(id: string): Promise<SavedInterview> {
  const res = await fetch(`/api/interviews/${id}`);
  if (res.status === 404) throw new InterviewGoneError();
  const saved = res.ok ? asSaved((await res.json()).session) : null;
  if (!saved) throw new Error("The interview could not be read.");
  return saved;
}

/** Saves these answers as a file on this device. */
function download({ responses, reportId, unanswered }: FinishedInterview) {
  const exportData = {
    interviewSummary: responses.map((qa) => ({
      question: qa.questionText,
      answer: answerText(qa.questionId, qa.answer),
    })),
    ...(unanswered ? { questionsNotAnswered: unanswered } : {}),
    timestamp: new Date().toISOString(),
    reportId,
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
}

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
  const [linkedReportId, setLinkedReportId] = useState<string | null>(null);
  const [unanswered, setUnanswered] = useState(0);
  const showFinished = useCallback((saved: FinishedInterview) => {
    setQuestionsAndAnswers(saved.responses);
    setLinkedReportId(saved.reportId ?? null);
    setUnanswered(saved.unanswered ?? 0);
  }, []);

  // The newest thing asked for. Anything older, or for another interview, says
  // nothing about what is on the page by the time it is answered.
  const newest = useRef(0);
  const begin = useCallback(() => {
    const mine = ++newest.current;
    return () => newest.current === mine;
  }, []);

  // RA-1213: debounced autosave + status indicator for in-progress interviews.
  const autosave = useInterviewAutosave();
  const [unsaved, setUnsaved] = useState<"no" | "kept" | "only here">("no");
  const handleUnsavedChange = useCallback(
    (waiting: boolean, onlyHere: boolean) =>
      setUnsaved(!waiting ? "no" : onlyHere ? "only here" : "kept"),
    [],
  );
  const { enqueue } = autosave;
  const handleAnswersChange = useCallback(
    (payload: { sessionId: string; answers: InterviewQuestionAnswer[] }) => {
      enqueue(payload.sessionId, payload.answers);
    },
    [enqueue],
  );

  // View-only summary: when opened with sessionId only (e.g. from reports "View summary")
  const viewOnly = Boolean(sessionId) && !formTemplateId;
  const loadSummary = useCallback(
    async () => {
      const isCurrent = begin();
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
        showFinished({ ...session, responses: session.responses ?? [] });
        // What an earlier try at finishing it said is out of date.
        setFinishing({ state: "saved" });
        setInterviewStatus("completed");
      } catch {
        if (isCurrent()) setInterviewStatus("error");
      }
    },
    [begin, sessionId, router, showFinished],
  );
  useEffect(() => {
    if (viewOnly) void loadSummary();
  }, [viewOnly, loadSummary]);
  // Nothing is opened to look at a summary: opening one can change it.
  const status =
    viewOnly && interviewStatus === "in_progress" ? "loading" : interviewStatus;

  // Whether the interview just answered has been marked finished.
  const [finishing, setFinishing] = useState<
    | { state: "saved" | "gone" }
    | { state: "saving"; read: boolean }
    // Without the answers as they are saved now, none are shown as saved.
    | { state: "failed" | "unknown"; sessionId: string; why: string; read: boolean }
  >({ state: "saved" });

  // One panel to an interview. The link can change to another one while this
  // page stays open, or from looking at one to answering it; a new interview
  // getting its own link is the same one.
  const asked = viewOnly
    ? `view:${sessionId}`
    : (sessionId ?? `new:${formTemplateId}:${reportId ?? ""}:${jobType}`);
  const [panel, setPanel] = useState({ key: 0, interview: asked, asked });
  if (panel.asked !== asked) {
    const same = panel.interview === asked;
    setPanel({ key: same ? panel.key : panel.key + 1, interview: asked, asked });
    if (!same) {
      setInterviewStatus("in_progress");
      setQuestionsAndAnswers(null);
      setLinkedReportId(null);
      setUnanswered(0);
      setUnsaved("no");
      setFinishing({ state: "saved" });
    }
  }
  useEffect(
    () => () => {
      newest.current++;
    },
    [panel.key, viewOnly],
  );
  /** The interview being answered, and whose it is. */
  const openedRef = useRef<{ id: string; userId: string } | null>(null);
  const handleOpened = useCallback(
    (opened: { sessionId: string; reportId: string | null; userId: string }) => {
      openedRef.current = { id: opened.sessionId, userId: opened.userId };
      setPanel((now) => ({ ...now, interview: opened.sessionId }));
      setLinkedReportId(opened.reportId);
    },
    [],
  );

  const finishInterview = useCallback(async (id: string, read = true) => {
    const isCurrent = begin();
    const show = (to: Parameters<typeof setFinishing>[0], saved?: FinishedInterview) => {
      // Another interview is on the page by now.
      if (!isCurrent()) return;
      if (saved) showFinished(saved);
      setFinishing(to);
    };
    // Trying again knows no more of the answers than the try before it did.
    setFinishing({ state: "saving", read });
    // It can be open again, with something newer typed, before this is answered.
    const edits =
      openedRef.current?.id === id
        ? unsavedAnswers.edits(openedRef.current)
        : new Set<string>();
    const copy = localSnapshotNow(id);
    let refused: string | null = null;
    let saved: SavedInterview | null = null;
    try {
      const res = await fetch(`/api/interviews/${id}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ status: "COMPLETED" }),
      });
      const body = await res.json().catch(() => null);
      const now = res.ok ? asSaved(body?.session) : null;
      if (now?.finished) saved = now;
      else if (res.status === 404) {
        show({ state: "gone" });
        return;
      }
      // Anything else says nothing about an earlier try that went unanswered.
      else if ([400, 409, 422].includes(res.status)) {
        refused = apiErrorMessage(body) ?? "Try again in a moment.";
      }
    } catch {
      // The answer was lost, which does not say whether it was finished.
    }
    const tryLater = "Check your connection, then try again.";
    if (!saved) {
      try {
        // Refused or not, another page can have changed the answers since.
        saved = await readSaved(id);
      } catch (error) {
        if (error instanceof InterviewGoneError) {
          show({ state: "gone" });
          return;
        }
        show({
          state: refused === null ? "unknown" : "failed",
          sessionId: id,
          why: refused ?? tryLater,
          read: false,
        });
        return;
      }
    }
    if (!saved.finished) {
      show(
        { state: "failed", sessionId: id, why: refused ?? tryLater, read: true },
        saved,
      );
      return;
    }
    // RA-1213: interview submitted, discard local autosave snapshot.
    clearLocalSnapshot(id, copy);
    unsavedAnswers.finished({ id, ...saved }, edits);
    show({ state: "saved" }, saved);
  }, [begin, showFinished]);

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

  const shownInterview = sessionId ?? panel.interview;
  const handleExportSummary = useCallback(async () => {
    const isCurrent = begin();
    try {
      // What is downloaded is what is saved now, not what this page last read.
      const saved = await readSaved(shownInterview).catch(() => null);
      if (!isCurrent()) return;
      if (!saved?.finished) {
        toast.error(
          "Nothing was downloaded. The interview could not be read, or it was opened again on another page. Reload this page to see it.",
        );
        return;
      }
      showFinished(saved);
      download(saved);
    } catch (error) {
      console.error("Error exporting summary:", error);
      toast.error(
        `Export failed: ${error instanceof Error ? error.message : "Unknown error"}`,
      );
    }
  }, [begin, shownInterview, showFinished]);

  const handleSkipInterview = useCallback(() => {
    router.push(
      linkedReportId ? `/dashboard/reports/${linkedReportId}` : "/dashboard/reports",
    );
  }, [linkedReportId, router]);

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
        {status === "in_progress" && (
          <AutosaveIndicator
            unsaved={unsaved}
            status={autosave.sessionId === shownInterview ? autosave.status : "idle"}
            lastSavedAt={autosave.lastSavedAt}
          />
        )}
      </div>

      {status === "in_progress" && (
        <div className="flex-1 flex flex-col overflow-hidden">
          <div className="flex-1 overflow-y-auto px-6 py-6">
            <div className="max-w-9xl mx-auto">
              <GuidedInterviewPanel
                key={panel.key}
                onOpened={handleOpened}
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
                onUnsavedChange={handleUnsavedChange}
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

      {status === "completed" && questionsAndAnswers && (
        <div className="flex-1 overflow-y-auto px-6 py-6">
          <div className="max-w-9xl mx-auto space-y-6">
            {finishing.state === "saved" && unanswered > 0 && (
              <Alert>
                <AlertCircle className="h-4 w-4" />
                <AlertDescription>
                  <strong>
                    This interview was finished with {unanswered}{" "}
                    {unanswered === 1 ? "question" : "questions"} not answered.
                  </strong>{" "}
                  <button
                    type="button"
                    className="underline"
                    onClick={() => router.push(`/dashboard/interviews/${shownInterview}`)}
                  >
                    Open it to answer {unanswered === 1 ? "it" : "them"}
                  </button>
                </AlertDescription>
              </Alert>
            )}
            {finishing.state === "gone" && (
              <Alert variant="destructive">
                <AlertCircle className="h-4 w-4" />
                <AlertDescription>
                  <strong>This interview can&apos;t be opened any more.</strong> It
                  may have been deleted or moved, so we can&apos;t tell whether it was
                  finished.{" "}
                  <button type="button" className="underline" onClick={handleBackToReports}>
                    Back to reports
                  </button>
                </AlertDescription>
              </Alert>
            )}
            {finishing.state === "saved" && unanswered === 0 && (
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
            {finishing.state === "unknown" && (
              <Alert variant="destructive">
                <AlertCircle className="h-4 w-4" />
                <AlertDescription>
                  <strong>We could not tell whether this was finished.</strong>{" "}
                  Each answer was saved as you gave it, and trying again is safe.{" "}
                  {finishing.why}{" "}
                  <button
                    type="button"
                    className="underline"
                    onClick={() => void finishInterview(finishing.sessionId, finishing.read)}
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
                  <strong>This interview is not finished yet.</strong>{" "}
                  {finishing.read
                    ? "The answers below are saved."
                    : "The saved answers could not be read just now, so they are not shown."}{" "}
                  {finishing.why}{" "}
                  <button
                    type="button"
                    className="underline"
                    onClick={() => void finishInterview(finishing.sessionId, finishing.read)}
                  >
                    Try again
                  </button>
                </AlertDescription>
              </Alert>
            )}
            {/* Checks what was saved, once it is known. */}
            {finishing.state === "saved" && (
              <InterviewValidationPanel
                // What it found was about the answers as they were then.
                key={JSON.stringify([shownInterview, questionsAndAnswers])}
                sessionId={shownInterview}
                questionsAndAnswers={questionsAndAnswers}
              />
            )}
            {finishing.state !== "gone" && !("read" in finishing && !finishing.read) && (
              <InterviewQuestionAnswerSummary
                questionsAndAnswers={questionsAndAnswers}
                onBackToReports={handleBackToReports}
                onGoToReport={linkedReportId ? handleGoToReport : undefined}
                onExport={finishing.state === "saved" ? handleExportSummary : undefined}
                reportId={linkedReportId}
              />
            )}
          </div>
        </div>
      )}

      {status === "loading" && (
        <div className="flex-1 flex items-center justify-center px-6 py-6">
          <div className="flex flex-col items-center gap-3">
            <Loader2 className="h-8 w-8 animate-spin text-brand-harbour-500" />
            <p className="text-sm text-slate-600 dark:text-slate-400">
              Loading interview summary...
            </p>
          </div>
        </div>
      )}

      {status === "error" && (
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
 * "Saving…", "All changes saved", "Failed to save — retrying", and that it is no
 * longer being tried. Each answer is saved by itself, so this is only the copy.
 */
function AutosaveIndicator({
  unsaved,
  status,
  lastSavedAt,
}: {
  unsaved: "no" | "kept" | "only here";
  status: AutosaveStatus;
  lastSavedAt: Date | null;
}) {
  if (unsaved !== "no") {
    return (
      <p
        className="mt-2 inline-flex items-center gap-1.5 text-xs text-amber-700 dark:text-amber-400"
        role="status"
        aria-live="polite"
      >
        <CloudOff className="h-3.5 w-3.5" aria-hidden="true" />
        {unsaved === "kept"
          ? "Something you entered is not saved yet"
          : "Something you entered is not saved yet, and this device can't keep it. Save it before you close or reload this page."}
      </p>
    );
  }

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
      {status === "failed"
        ? "The safety copy was not saved. It is tried again with your next answer."
        : "Failed to save — retrying"}
    </p>
  );
}
