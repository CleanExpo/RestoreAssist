/**
 * Guided Interview Panel
 * Main component for premium guided interview flow
 * Orchestrates question progression and answer recording
 */

"use client";

import React, { useState, useEffect, useCallback, useRef } from "react";
import { useRouter } from "next/navigation";
import { isCapacitorIOS } from "@/lib/capacitor";
import BillingGate from "@/components/capacitor/BillingGate";
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { AlertCircle, Loader2, CheckCircle2, Lock, Crown } from "lucide-react";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { QuestionCard, type AnswerDraft } from "./QuestionCard";
import { ProgressRing } from "./ProgressRing";
import { BottomActionBar } from "./BottomActionBar";
import { AISuggestedQuestion, isUnsaved, type FollowUp } from "./AISuggestedQuestion";
import type { Question } from "@/lib/interview";
import { answerText, isAnswered } from "@/lib/interview/answer-value";
import { isQuestionShown, sameAnswer } from "@/lib/interview/conditions";
import { apiErrorMessage } from "@/lib/api-error-message";

/** What an accepted AI follow-up is saved under. */
const FOLLOW_UP_PREFIX = "ai-suggestion-";

/** The keys of attempts not yet answered, for when storage is switched off. */
const startKeys = new Map<string, string>();

/**
 * The key for one attempt at starting an interview. It outlasts a reload, so
 * trying again after a lost reply opens the same interview, not a second one.
 * Without storage it lasts as long as the page, so trying again there does too.
 */
function startAttempt(body: string): { key: string; done: () => void } {
  const name = `ra-interview-start:${body}`;
  let key = startKeys.get(name);
  try {
    key = window.sessionStorage.getItem(name) ?? key;
  } catch {
    // Storage can be switched off.
  }
  key ??= crypto.randomUUID();
  startKeys.set(name, key);
  try {
    window.sessionStorage.setItem(name, key);
  } catch {
    // The page keeps it.
  }
  return {
    key,
    done: () => {
      startKeys.delete(name);
      try {
        window.sessionStorage.removeItem(name);
      } catch {
        // It was never stored.
      }
    },
  };
}

/** Which part of the interview a question belongs to. */
function tierOf(question: Question | null): number {
  const place = question?.sequenceNumber;
  if (!place || place <= 5) return 1;
  if (place <= 8) return 2;
  return place <= 13 ? 3 : 4;
}

/** How long it took, in the words the summary uses. */
function timeTaken(from: number, to: number): string {
  const seconds = Math.max(0, Math.round((to - from) / 1000));
  if (seconds < 60) return `${seconds} sec`;
  const minutes = Math.round(seconds / 60);
  return minutes < 60 ? `${minutes} min` : `${Math.floor(minutes / 60)} h ${minutes % 60} min`;
}

/**
 * Interview state management
 */
interface InterviewState {
  sessionId: string;
  currentTier: number;
  currentQuestion: Question | null;
  allQuestions: Question[];
  tieredQuestions: {
    tier1: Question[];
    tier2: Question[];
    tier3: Question[];
    tier4: Question[];
  };
  answers: Map<string, any>;
  totalQuestions: number;
  answeredQuestions: number;
  progressPercentage: number;
  estimatedDurationMinutes: number;
  standardsCovered: string[];
  isLoading: boolean;
  error: string | null;
  status: "STARTED" | "IN_PROGRESS" | "COMPLETED" | "ERROR";
}

/** The progress the server counted, which is the one that is saved. */
interface SavedProgress {
  totalAnswered: number;
  totalQuestions: number;
  progressPercentage: number;
  /** Whether every question it asks has been answered, as the server counts them. */
  sessionStatus: "IN_PROGRESS" | "COMPLETED" | "ABANDONED";
  /** Which answer this now is. Sent back with a correction to it. */
  revision: string;
}

/** An interview as it is saved, whoever saved it. */
interface SavedInterview {
  id: string;
  formTemplateId: string;
  status: string;
  startedAt?: string | null;
  completedAt?: string | null;
  responses?: SavedAnswer[];
  ruledOut?: SavedAnswer[];
}
interface SavedAnswer extends InterviewQuestionAnswer {
  revision: string;
}

/** The interview asked for is not there, so there is nothing to carry on with. */
class InterviewMissingError extends Error {}

const SAFE = "Your saved answers are safe.";

async function readInterview(sessionId: string): Promise<SavedInterview> {
  const response = await fetch(`/api/interviews/${sessionId}`);
  if (response.status === 404) {
    throw new InterviewMissingError(
      "This interview could not be found. It may have been deleted, or belong to another account.",
    );
  }
  const data = response.ok ? await response.json().catch(() => null) : null;
  if (!data?.session) {
    throw new Error(
      `Your interview could not be opened. ${SAFE} Check your connection and try again.`,
    );
  }
  return data.session;
}

/** The first question still to be answered, leaving out any that are ruled out. */
function nextUnanswered(questions: Question[], answers: Map<string, unknown>) {
  return (
    questions.find(
      (q) => !answers.has(q.id) && isQuestionShown(q, (field) => answers.get(field)),
    ) ?? null
  );
}

/** One question and its answer for summary review */
export interface InterviewQuestionAnswer {
  questionId: string;
  questionText: string;
  answer: unknown;
}

interface GuidedInterviewPanelProps {
  formTemplateId: string;
  jobType?: string;
  postcode?: string;
  experienceLevel?: "novice" | "experienced" | "expert";
  sessionId?: string;
  reportId?: string;
  onComplete?: (
    questionsAndAnswers: InterviewQuestionAnswer[],
    sessionId: string,
  ) => void;
  onCancel?: () => void;
  showAutoPopulatedFields?: boolean;
  /**
   * RA-1213: emitted whenever the answers map changes (on answer submit or
   * session restore). Parent uses this to drive the debounced autosave +
   * "All changes saved" indicator and the localStorage fallback.
   */
  onAnswersChange?: (payload: {
    sessionId: string;
    answers: InterviewQuestionAnswer[];
  }) => void;
}

/**
 * Main Interview Panel Component
 */
export function GuidedInterviewPanel({
  formTemplateId,
  jobType = "WATER_DAMAGE",
  postcode,
  experienceLevel,
  sessionId: resumeSessionId,
  reportId,
  onComplete,
  onCancel,
  showAutoPopulatedFields: _showAutoPopulatedFields = true,
  onAnswersChange,
}: GuidedInterviewPanelProps) {
  const router = useRouter();
  const [showUpgradePrompt, setShowUpgradePrompt] = useState(false);
  const [lockedTier, setLockedTier] = useState<number | null>(null);
  // RA-1199: AI-suggested follow-up answers captured as addenda, not in the
  // rigid template flow. Appended to the final summary on complete.
  const [aiAddenda, setAiAddenda] = useState<InterviewQuestionAnswer[]>([]);
  // The follow-up on the page. Kept here so finishing never throws it away.
  const [followUp, setFollowUp] = useState<FollowUp | null>(null);
  /** The interview somebody came back to is not there. */
  const [missing, setMissing] = useState(false);
  const [interviewState, setInterviewState] = useState<InterviewState>({
    sessionId: "",
    currentTier: 1,
    currentQuestion: null,
    allQuestions: [],
    tieredQuestions: { tier1: [], tier2: [], tier3: [], tier4: [] },
    answers: new Map(),
    totalQuestions: 0,
    answeredQuestions: 0,
    progressPercentage: 0,
    estimatedDurationMinutes: 0,
    standardsCovered: [],
    isLoading: true,
    error: null,
    status: "STARTED",
  });

  const startTimeRef = useRef<number | null>(null);
  const endTimeRef = useRef<number | null>(null);
  /** What was entered on a card and not saved, by question. */
  const draftsRef = useRef(new Map<string, AnswerDraft>());
  /** An answer is on its way, so the card it came from stays. */
  const savingRef = useRef(false);
  /** The answers as they were read. A page that only opened has none to save. */
  const readAnswersRef = useRef<Map<string, unknown> | null>(null);
  /** The saved answer this page last saw to each question. */
  const revisionsRef = useRef(new Map<string, string>());
  const isInitializingRef = useRef(false);
  const hasInitializedRef = useRef(false);

  // RA-1213: notify parent whenever answers change so it can autosave + show indicator.
  useEffect(() => {
    if (!onAnswersChange) return;
    if (!interviewState.sessionId) return;
    if (interviewState.answers.size === 0) return;
    if (interviewState.answers === readAnswersRef.current) return;
    const payload: InterviewQuestionAnswer[] = Array.from(
      interviewState.answers.entries(),
    ).map(([questionId, answer]) => {
      const q = interviewState.allQuestions.find((qq) => qq.id === questionId);
      return { questionId, questionText: q?.text ?? "", answer };
    });
    onAnswersChange({ sessionId: interviewState.sessionId, answers: payload });
  }, [
    interviewState.answers,
    interviewState.sessionId,
    interviewState.allQuestions,
    onAnswersChange,
  ]);

  /**
   * Initialize interview on mount - only once
   */
  useEffect(() => {
    console.log("[INIT] useEffect triggered", {
      hasInitialized: hasInitializedRef.current,
      isInitializing: isInitializingRef.current,
      resumeSessionId,
    });

    // Prevent multiple initializations - only check refs (not state, which is stale in closure)
    if (hasInitializedRef.current) {
      console.log("[INIT] Already initialized, skipping");
      return;
    }

    if (isInitializingRef.current) {
      console.log("[INIT] Already initializing, skipping");
      return;
    }

    console.log("[INIT] Starting initialization...");

    const init = async () => {
      try {
        console.log("[INIT] Init function called", { resumeSessionId });
        if (resumeSessionId) {
          console.log("[INIT] Restoring session:", resumeSessionId);
          await restoreSession(resumeSessionId);
        } else {
          console.log("[INIT] Starting new interview");
          await initializeInterview();
        }
      } catch (error) {
        console.error("[INIT] Error initializing interview:", error);
        console.error(
          "[INIT] Error stack:",
          error instanceof Error ? error.stack : "No stack trace",
        );
        // Reset refs on error so user can retry
        hasInitializedRef.current = false;
        isInitializingRef.current = false;
        setInterviewState((prev) => ({
          ...prev,
          isLoading: false,
          error:
            error instanceof Error
              ? error.message
              : "Failed to initialize interview",
          status: "ERROR",
        }));
      }
    };

    init();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []); // Only run once on mount - don't include state or callbacks to prevent re-runs

  /**
   * Start interview - fetch initial questions
   */
  const initializeInterview = useCallback(async () => {
    console.log("[INIT_INTERVIEW] Called", {
      isInitializing: isInitializingRef.current,
      hasInitialized: hasInitializedRef.current,
    });

    // Prevent multiple calls - only check refs, not state (state causes re-renders)
    if (isInitializingRef.current) {
      console.log("[INIT_INTERVIEW] Already initializing, aborting");
      return;
    }

    if (hasInitializedRef.current) {
      console.log("[INIT_INTERVIEW] Already initialized, aborting");
      return;
    }

    console.log("[INIT_INTERVIEW] Setting isInitializingRef to true");
    isInitializingRef.current = true;

    try {
      console.log("[INIT_INTERVIEW] Setting loading state");
      setInterviewState((prev) => {
        console.log("[INIT_INTERVIEW] Previous state:", {
          isLoading: prev.isLoading,
          sessionId: prev.sessionId,
        });
        return { ...prev, isLoading: true, error: null };
      });

      console.log("[INIT_INTERVIEW] Starting interview with:", {
        formTemplateId,
        jobType,
        postcode,
        experienceLevel,
      });

      // Add timeout to prevent hanging
      const controller = new AbortController();
      const timeoutId = setTimeout(() => {
        console.error("Interview start request timed out after 30 seconds");
        controller.abort();
      }, 30000); // 30 second timeout

      console.log(
        "[INIT_INTERVIEW] Making API request to /api/forms/interview/start",
      );
      const body = JSON.stringify({
        formTemplateId,
        jobType,
        postcode,
        experienceLevel,
        reportId: reportId || undefined,
      });
      const attempt = startAttempt(body);
      const response = await fetch("/api/forms/interview/start", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "Idempotency-Key": attempt.key,
        },
        body,
        signal: controller.signal,
      });

      clearTimeout(timeoutId);
      // A refusal is an answer, so the next try is a new attempt. 409 means the
      // first one is still running.
      if (!response.ok && response.status < 500 && response.status !== 409) {
        attempt.done();
      }

      console.log("[INIT_INTERVIEW] API response received:", {
        status: response.status,
        statusText: response.statusText,
        ok: response.ok,
      });

      if (!response.ok) {
        const errorData = await response.json().catch(() => ({}));
        const errorMessage = apiErrorMessage(errorData) || response.statusText;
        console.error("[INIT_INTERVIEW] API error:", {
          status: response.status,
          error: errorMessage,
          errorData,
        });
        throw new Error(`Failed to start interview: ${errorMessage}`);
      }

      console.log("[INIT_INTERVIEW] Parsing response JSON...");
      const data = await response.json();
      if (data?.sessionId) attempt.done();

      console.log("[INIT_INTERVIEW] Response data parsed:", {
        hasSessionId: !!data.sessionId,
        sessionId: data.sessionId,
        questionsCount: data.questions?.length || 0,
        totalQuestions: data.totalQuestions,
        hasTieredQuestions: !!data.tieredQuestions,
        tier1Count: data.tieredQuestions?.tier1?.length || 0,
        tier2Count: data.tieredQuestions?.tier2?.length || 0,
        tier3Count: data.tieredQuestions?.tier3?.length || 0,
        tier4Count: data.tieredQuestions?.tier4?.length || 0,
        fullData: data,
      });

      // Validate response data
      if (!data || !data.sessionId) {
        console.error(
          "[INIT_INTERVIEW] Invalid response: missing sessionId",
          data,
        );
        throw new Error("Invalid response from server: missing sessionId");
      }

      console.log("[INIT_INTERVIEW] Validating questions...", {
        hasQuestions: !!data.questions,
        isArray: Array.isArray(data.questions),
        length: data.questions?.length || 0,
      });

      if (
        !data.questions ||
        !Array.isArray(data.questions) ||
        data.questions.length === 0
      ) {
        console.error("[INIT_INTERVIEW] No questions in response:", {
          questions: data.questions,
          tieredQuestions: data.tieredQuestions,
          allData: data,
        });
        throw new Error(
          "No questions returned from server. Please check your subscription tier.",
        );
      }

      // Push sessionId to URL for resume capability
      if (typeof window !== "undefined" && data.sessionId) {
        const url = new URL(window.location.href);
        url.searchParams.set("sessionId", data.sessionId);
        window.history.replaceState({}, "", url.toString());
      }

      // Flatten all questions from all tiers for allQuestions
      const allQuestionsFlat = [
        ...(data.tieredQuestions?.tier1 || []),
        ...(data.tieredQuestions?.tier2 || []),
        ...(data.tieredQuestions?.tier3 || []),
        ...(data.tieredQuestions?.tier4 || []),
      ];

      // Use questions from response, or fallback to flattened questions
      const questionsToUse =
        data.questions && data.questions.length > 0
          ? data.questions
          : allQuestionsFlat;

      const firstQuestion = questionsToUse[0] || allQuestionsFlat[0] || null;

      if (!firstQuestion) {
        throw new Error("No questions available to start the interview");
      }

      console.log("[INIT_INTERVIEW] Preparing state update:", {
        sessionId: data.sessionId,
        firstQuestionId: firstQuestion.id,
        firstQuestionText: firstQuestion.text?.substring(0, 50),
        totalQuestions: data.totalQuestions || allQuestionsFlat.length,
        questionsCount: questionsToUse.length,
        allQuestionsFlatCount: allQuestionsFlat.length,
      });

      startTimeRef.current = Date.now();
      endTimeRef.current = null;
      setMissing(false);
      console.log("[INIT_INTERVIEW] Calling setInterviewState...");
      setInterviewState((prev) => {
        const newState = {
          ...prev,
          sessionId: data.sessionId,
          currentTier: data.currentTier || 1,
          currentQuestion: firstQuestion,
          allQuestions:
            allQuestionsFlat.length > 0 ? allQuestionsFlat : questionsToUse,
          tieredQuestions: data.tieredQuestions || {
            tier1: [],
            tier2: [],
            tier3: [],
            tier4: [],
          },
          totalQuestions:
            data.totalQuestions ||
            allQuestionsFlat.length ||
            questionsToUse.length,
          estimatedDurationMinutes: data.estimatedDuration || 10,
          standardsCovered: data.standardsCovered || [],
          isLoading: false,
          status: "IN_PROGRESS" as const,
        };
        console.log("[INIT_INTERVIEW] New state:", {
          sessionId: newState.sessionId,
          isLoading: newState.isLoading,
          status: newState.status,
          hasCurrentQuestion: !!newState.currentQuestion,
          totalQuestions: newState.totalQuestions,
        });
        return newState;
      });

      console.log("[INIT_INTERVIEW] Setting isInitializingRef to false");
      isInitializingRef.current = false;
      hasInitializedRef.current = true;
      console.log("[INIT_INTERVIEW] Interview initialized successfully");
    } catch (error) {
      let errorMessage = "Failed to start interview";

      if (error instanceof Error) {
        if (error.name === "AbortError") {
          errorMessage = "Request timed out. Please try again.";
        } else {
          errorMessage = error.message;
        }
      }

      console.error("[INIT_INTERVIEW] Error starting interview:", error);
      console.error(
        "[INIT_INTERVIEW] Error stack:",
        error instanceof Error ? error.stack : "No stack trace",
      );
      isInitializingRef.current = false;
      hasInitializedRef.current = false; // Allow retry on error
      setInterviewState((prev) => {
        console.log("[INIT_INTERVIEW] Setting error state");
        return {
          ...prev,
          isLoading: false,
          error: errorMessage,
          status: "ERROR",
        };
      });
    }
  }, [formTemplateId, jobType, postcode, experienceLevel, reportId]); // Removed interviewState dependencies to prevent re-creation

  /**
   * Take the answers as they are saved now, which another page can have
   * changed. Gives how far through they are and the next question to ask.
   */
  const takeSaved = useCallback((saved: SavedInterview, questions: Question[]) => {
    const answers = new Map<string, any>();
    const followUps: InterviewQuestionAnswer[] = [];
    revisionsRef.current.clear();
    for (const given of [...(saved.responses ?? []), ...(saved.ruledOut ?? [])]) {
      revisionsRef.current.set(given.questionId, given.revision);
      if (String(given.questionId).startsWith(FOLLOW_UP_PREFIX)) {
        followUps.push({
          questionId: given.questionId,
          questionText: given.questionText,
          answer: given.answer,
        });
      } else if (isAnswered(given.answer)) {
        answers.set(given.questionId, given.answer);
      }
    }
    setAiAddenda(followUps);
    readAnswersRef.current = answers;

    const time = (value?: string | null) => (value ? Date.parse(value) || null : null);
    startTimeRef.current = time(saved.startedAt) ?? startTimeRef.current ?? Date.now();
    endTimeRef.current = time(saved.completedAt);

    // The same questions as someone who never left would be asked.
    const shown = questions.filter((q) =>
      isQuestionShown(q, (field) => answers.get(field)),
    );
    const answeredQuestions = shown.filter((q) => answers.has(q.id)).length;
    return {
      answers,
      next: nextUnanswered(questions, answers),
      answeredQuestions,
      totalQuestions: shown.length,
      progressPercentage:
        shown.length > 0 ? Math.round((answeredQuestions / shown.length) * 100) : 0,
    };
  }, []);

  /**
   * Restore session from saved answers
   */
  const restoreSession = useCallback(
    async (sessionId: string) => {
      console.log("[RESTORE_SESSION] Called", {
        sessionId,
        isInitializing: isInitializingRef.current,
        hasInitialized: hasInitializedRef.current,
      });

      // Prevent multiple calls - only check refs
      if (isInitializingRef.current) {
        console.log("[RESTORE_SESSION] Already initializing, aborting");
        return;
      }

      if (hasInitializedRef.current) {
        console.log("[RESTORE_SESSION] Already initialized, aborting");
        return;
      }

      isInitializingRef.current = true;

      try {
        console.log("[RESTORE_SESSION] Setting loading state");
        setInterviewState((prev) => ({
          ...prev,
          isLoading: true,
          error: null,
        }));

        const savedSession = await readInterview(sessionId);

        // Re-initialize questions via start API
        const startResponse = await fetch("/api/forms/interview/start", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            formTemplateId: savedSession.formTemplateId,
            resumeSessionId: savedSession.id,
            jobType,
            postcode,
          }),
        });

        const startData = startResponse.ok
          ? await startResponse.json().catch(() => null)
          : null;
        if (!startData?.questions) {
          throw new Error(
            `The questions could not be opened. ${SAFE} Check your connection and try again.`,
          );
        }

        const everyQuestion: Question[] = startData.tieredQuestions
          ? (Object.values(startData.tieredQuestions).flat() as Question[])
          : startData.questions;
        const read = takeSaved(savedSession, everyQuestion);

        setInterviewState((prev) => ({
          ...prev,
          ...read,
          sessionId: savedSession.id,
          currentTier: tierOf(read.next),
          currentQuestion:
            read.next || startData.questions[startData.questions.length - 1],
          allQuestions: everyQuestion,
          tieredQuestions: startData.tieredQuestions,
          estimatedDurationMinutes: startData.estimatedDuration,
          standardsCovered: startData.standardsCovered,
          isLoading: false,
          status: read.next ? "IN_PROGRESS" : "COMPLETED",
        }));
        setMissing(false);

        console.log("[RESTORE_SESSION] Setting isInitializingRef to false");
        isInitializingRef.current = false;
        hasInitializedRef.current = true;
        console.log("[RESTORE_SESSION] Session restored successfully");
      } catch (error) {
        const errorMessage =
          error instanceof Error ? error.message : "Failed to restore session";
        console.error("[RESTORE_SESSION] Error restoring session:", error);
        console.error(
          "[RESTORE_SESSION] Error stack:",
          error instanceof Error ? error.stack : "No stack trace",
        );
        isInitializingRef.current = false;
        hasInitializedRef.current = false; // Allow retry on error
        setMissing(error instanceof InterviewMissingError);
        setInterviewState((prev) => ({
          ...prev,
          isLoading: false,
          error: errorMessage,
          status: "ERROR",
        }));
      }
    },
    [jobType, postcode, takeSaved],
  );

  /**
   * Save one answer. When somebody has answered it differently since this page
   * last looked, nothing is saved and both stay visible: sending again
   * replaces the other one.
   */
  const saveAnswer = useCallback(
    async (
      questionId: string,
      answer: unknown,
      followUpQuestion?: string,
    ): Promise<SavedProgress> => {
      const response = await fetch("/api/forms/interview/answer", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          sessionId: interviewState.sessionId,
          questionId,
          answer,
          followUpQuestion,
          replaces: revisionsRef.current.get(questionId) ?? null,
        }),
      });
      const data = await response.json().catch(() => null);
      if (response.status === 409 && data?.current) {
        // Whoever answered this can have answered others too.
        const now = await readInterview(interviewState.sessionId).catch(() => null);
        if (now) {
          const { next: _next, ...read } = takeSaved(now, interviewState.allQuestions);
          setInterviewState((prev) => ({ ...prev, ...read }));
        }
        revisionsRef.current.set(questionId, data.current.revision);
        throw new Error(
          `This question was already answered: ${answerText(questionId, data.current.answer)}. Yours is not saved. To replace that answer with yours, save it again.`,
        );
      }
      // Only the server's own account of it says that it was saved.
      if (
        !response.ok ||
        typeof data?.revision !== "string" ||
        typeof data.totalAnswered !== "number" ||
        typeof data.totalQuestions !== "number"
      ) {
        throw new Error(
          apiErrorMessage(data) ||
            "Your answer was not saved. Check your connection and try again.",
        );
      }
      revisionsRef.current.set(questionId, data.revision);
      return data;
    },
    [interviewState.sessionId, interviewState.allQuestions, takeSaved],
  );

  /**
   * Record answer and get next question
   */
  const handleAnswer = useCallback(
    async (answer: any) => {
      if (!interviewState.currentQuestion || !interviewState.sessionId) {
        return;
      }

      savingRef.current = true;
      try {
        setInterviewState((prev) => ({ ...prev, isLoading: true }));

        const questionId = interviewState.currentQuestion.id;
        const newAnswers = new Map(interviewState.answers);
        newAnswers.set(questionId, answer);

        const progress = await saveAnswer(questionId, answer);
        draftsRef.current.delete(questionId);

        const questions = interviewState.allQuestions;
        const unanswered = (q: Question) =>
          !newAnswers.has(q.id) && isQuestionShown(q, (field) => newAnswers.get(field));
        const place = questions.findIndex((q) => q.id === questionId);
        const skip = interviewState.currentQuestion.skipLogic?.find((rule) =>
          sameAnswer(answer, rule.answerValue),
        );
        // The next one still to be answered, then back for any that a jump
        // ahead, or a changed answer, left open.
        let nextQuestion =
          questions.find((q) => q.id === skip?.nextQuestionId && unanswered(q)) ??
          questions.slice(place + 1).find(unanswered) ??
          nextUnanswered(questions, newAnswers);
        let read: Partial<InterviewState> = {
          answers: newAnswers,
          answeredQuestions: progress.totalAnswered,
          totalQuestions: progress.totalQuestions,
          progressPercentage: progress.progressPercentage,
        };

        // The server counts every answer, whichever page gave it. When it does
        // not agree about whether this is finished, read what is saved.
        if (!nextQuestion !== (progress.sessionStatus === "COMPLETED")) {
          const now = await readInterview(interviewState.sessionId).catch(() => null);
          const taken = now && takeSaved(now, questions);
          if (!taken || (!taken.next && now.status !== "COMPLETED")) {
            hasInitializedRef.current = false;
            setInterviewState((prev) => ({
              ...prev,
              isLoading: false,
              status: "ERROR",
              error:
                "Your answer is saved. This interview was also changed somewhere else, and the rest of it could not be read. Try again to carry on.",
            }));
            return;
          }
          const { next, ...rest } = taken;
          nextQuestion = next;
          read = rest;
        }
        if (nextQuestion) endTimeRef.current = null;
        else endTimeRef.current ??= Date.now();

        setInterviewState((prev) => ({
          ...prev,
          ...read,
          currentQuestion: nextQuestion,
          currentTier: tierOf(nextQuestion),
          error: null,
          status: nextQuestion ? "IN_PROGRESS" : "COMPLETED",
          isLoading: false,
        }));
      } catch (error) {
        setInterviewState((prev) => ({ ...prev, isLoading: false }));
        // The card keeps what was entered and says why it was not saved.
        throw error;
      } finally {
        savingRef.current = false;
      }
    },
    [interviewState, saveAnswer, takeSaved],
  );

  /**
   * Navigate to previous question
   */
  const handlePrevious = useCallback(() => {
    if (!interviewState.currentQuestion || savingRef.current) return;

    const currentIndex = interviewState.allQuestions.findIndex(
      (q) => q.id === interviewState.currentQuestion!.id,
    );

    if (currentIndex > 0) {
      // Find previous question respecting conditionals
      for (let i = currentIndex - 1; i >= 0; i--) {
        const q = interviewState.allQuestions[i];

        // Check if this question should be shown
        if (isQuestionShown(q, (field) => interviewState.answers.get(field))) {
          setInterviewState((prev) => ({
            ...prev,
            currentQuestion: q,
            currentTier: tierOf(q),
          }));
          break;
        }
      }
    }
  }, [interviewState]);

  /**
   * Jump to specific question (from progress ring)
   */
  const handleJumpToQuestion = useCallback(
    (questionId: string) => {
      if (savingRef.current) return;
      const question = interviewState.allQuestions.find(
        (q) => q.id === questionId,
      );
      const questionIndex = interviewState.allQuestions.findIndex(
        (q) => q.id === questionId,
      );
      const currentIndex = interviewState.allQuestions.findIndex(
        (q) => q.id === interviewState.currentQuestion!.id,
      );

      // Can only jump to questions we've passed or already answered
      if (question && questionIndex <= currentIndex) {
        setInterviewState((prev) => ({
          ...prev,
          currentQuestion: question,
          currentTier: tierOf(question),
        }));
      }
    },
    [interviewState],
  );

  /**
   * Complete interview: pass questions and answers for summary review
   */
  const answersThatApply = Array.from(interviewState.answers.entries()).flatMap(
    ([questionId, answer]): InterviewQuestionAnswer[] => {
      const q = interviewState.allQuestions.find((qq) => qq.id === questionId);
      return q && !isQuestionShown(q, (field) => interviewState.answers.get(field))
        ? []
        : [{ questionId, questionText: q?.text ?? "", answer }];
    },
  );
  // Finishing waits for a follow-up being saved, or one typed and not saved.
  const waiting = isUnsaved(followUp);
  const handleComplete = () => {
    if (waiting) return;
    // RA-1199: append AI-suggested follow-ups the technician accepted.
    onComplete?.([...answersThatApply, ...aiAddenda], interviewState.sessionId);
  };

  /**
   * RA-1199: accept an AI-suggested follow-up as a free-text addendum. The
   * suggestion keeps its id, so saving it again never adds a second one.
   */
  const handleAcceptAISuggestion = useCallback(
    async (s: { id: string; question: string; answer: string }) => {
      const questionId = `${FOLLOW_UP_PREFIX}${s.id}`;
      await saveAnswer(questionId, s.answer, s.question);
      setAiAddenda((prev) => [
        ...prev.filter((saved) => saved.questionId !== questionId),
        {
          questionId,
          questionText: `AI follow-up: ${s.question}`,
          answer: s.answer,
        },
      ]);
    },
    [saveAnswer],
  );

  const currentId = interviewState.currentQuestion?.id;
  const keepDraft = useCallback(
    (draft: AnswerDraft) => {
      if (currentId) draftsRef.current.set(currentId, draft);
    },
    [currentId],
  );

  const tryAgain = () => {
    isInitializingRef.current = false;
    hasInitializedRef.current = false;
    // The same interview, when it is one somebody came back to.
    const id = missing ? undefined : interviewState.sessionId || resumeSessionId;
    void (id ? restoreSession(id) : initializeInterview());
  };

  // Render loading state
  if (interviewState.isLoading && !interviewState.currentQuestion) {
    return (
      <Card className="w-full h-full flex flex-col border-2 border-border/70 shadow-xl bg-gradient-to-br from-card via-card to-card/95">
        <CardContent className="flex-1 flex flex-col items-center justify-center py-16 gap-6">
          <div className="relative">
            <div className="absolute inset-0 rounded-full bg-primary/20 animate-ping" />
            <div className="relative w-16 h-16 rounded-full bg-gradient-to-br from-primary/20 to-primary/10 flex items-center justify-center border-2 border-primary/30">
              <Loader2 className="h-8 w-8 animate-spin text-primary" />
            </div>
          </div>
          <div className="text-center space-y-2">
            <p className="text-lg font-semibold text-foreground">
              Starting interview...
            </p>
            <p className="text-sm text-muted-foreground">
              Preparing your personalized questions
            </p>
          </div>
          {interviewState.error && (
            <div className="mt-4 max-w-md animate-in fade-in slide-in-from-bottom-4">
              <Alert variant="destructive" className="border-2">
                <AlertCircle className="h-5 w-5" />
                <AlertDescription className="font-medium">
                  {interviewState.error}
                </AlertDescription>
              </Alert>
              <Button
                onClick={tryAgain}
                className="mt-4 w-full h-11 text-base font-semibold shadow-lg hover:shadow-xl transition-all duration-200"
              >
                Retry
              </Button>
            </div>
          )}
        </CardContent>
      </Card>
    );
  }

  // Render error state
  if (interviewState.status === "ERROR") {
    return (
      <Card className="w-full h-full flex flex-col">
        <CardContent className="flex-1 flex flex-col pt-8">
          <Alert variant="destructive">
            <AlertCircle className="h-4 w-4" />
            <AlertDescription>{interviewState.error}</AlertDescription>
          </Alert>
          <Button onClick={tryAgain} className="mt-4 w-full">
            {missing ? "Start a new interview" : "Retry"}
          </Button>
        </CardContent>
      </Card>
    );
  }

  // Render completion state: detailed summary then "View full summary"
  if (interviewState.status === "COMPLETED") {
    const end = endTimeRef.current ?? Date.now();
    const timeSpent = timeTaken(startTimeRef.current ?? end, end);

    return (
      <Card className="w-full h-full flex flex-col border-2 border-green-200/60 dark:border-green-800/60 bg-gradient-to-b from-green-50/50 to-white dark:from-green-950/20 dark:to-slate-900">
        <CardHeader className="pb-2">
          <div className="flex items-center gap-3">
            <div className="flex h-10 w-10 items-center justify-center rounded-full bg-green-100 dark:bg-green-900/50">
              <CheckCircle2 className="h-6 w-6 text-success" />
            </div>
            <div>
              <CardTitle className="text-xl text-slate-900 dark:text-white">
                Interview Complete
              </CardTitle>
              <CardDescription className="text-sm text-slate-600 dark:text-slate-400">
                All questions answered. Review your answers below or open the
                full summary.
              </CardDescription>
            </div>
          </div>
        </CardHeader>
        <CardContent className="flex-1 overflow-y-auto space-y-5">
          {/* Stats */}
          <div className="grid grid-cols-3 gap-3">
            <div className="rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-800/50 p-3 text-center">
              <p className="text-xs font-medium uppercase tracking-wider text-muted-foreground">
                Questions
              </p>
              <p className="text-2xl font-bold text-slate-900 dark:text-white">
                {interviewState.answeredQuestions}
              </p>
              <p className="text-xs text-muted-foreground">
                of {interviewState.totalQuestions}
              </p>
            </div>
            <div className="rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-800/50 p-3 text-center">
              <p className="text-xs font-medium uppercase tracking-wider text-muted-foreground">
                Time
              </p>
              <p className="text-2xl font-bold text-slate-900 dark:text-white">
                {timeSpent}
              </p>
              <p className="text-xs text-muted-foreground">total</p>
            </div>
            <div className="rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-800/50 p-3 text-center">
              <p className="text-xs font-medium uppercase tracking-wider text-muted-foreground">
                Progress
              </p>
              <p className="text-2xl font-bold text-success">
                100%
              </p>
              <p className="text-xs text-muted-foreground">complete</p>
            </div>
          </div>

          {/* Standards covered */}
          {interviewState.standardsCovered.length > 0 && (
            <div>
              <p className="text-xs font-semibold uppercase tracking-wider text-muted-foreground mb-2">
                Standards covered
              </p>
              <div className="flex flex-wrap gap-1.5">
                {interviewState.standardsCovered.map((std) => (
                  <span
                    key={std}
                    className="inline-flex items-center rounded-md bg-info-subtle px-2 py-0.5 text-xs font-medium text-info-subtle-foreground"
                  >
                    {std}
                  </span>
                ))}
              </div>
            </div>
          )}

          {/* Answers at a glance */}
          <div>
            <p className="text-xs font-semibold uppercase tracking-wider text-muted-foreground mb-2">
              Your answers at a glance
            </p>
            <div className="max-h-64 overflow-y-auto rounded-lg border border-slate-200 dark:border-slate-700 bg-slate-50/50 dark:bg-slate-800/30 divide-y divide-slate-200 dark:divide-slate-700">
              {[...answersThatApply, ...aiAddenda].map((item) => (
                <div
                  key={item.questionId}
                  className="px-3 py-2.5 text-left hover:bg-slate-100/80 dark:hover:bg-slate-700/30 transition-colors"
                >
                  <p className="text-sm font-medium text-slate-900 dark:text-white line-clamp-2">
                    {item.questionText}
                  </p>
                  <p className="text-xs text-muted-foreground mt-1 line-clamp-1">
                    {answerText(item.questionId, item.answer)}
                  </p>
                </div>
              ))}
            </div>
          </div>

          {waiting && (
            <div>
              <p className="text-sm font-medium text-slate-900 dark:text-white">
                Save your follow-up answer, or dismiss it, before you finish.
              </p>
              <AISuggestedQuestion
                followUp={followUp}
                onFollowUp={setFollowUp}
                suggesting={false}
                sessionId={interviewState.sessionId}
                answeredQuestions={answersThatApply}
                remainingQuestions={[]}
                onAccept={handleAcceptAISuggestion}
              />
            </div>
          )}

          <div className="flex gap-2 pt-2">
            <Button
              onClick={handleComplete}
              disabled={waiting}
              className="flex-1"
              size="lg"
            >
              View full summary
            </Button>
            <Button
              onClick={onCancel}
              variant="outline"
              className="flex-1"
              size="lg"
            >
              Cancel
            </Button>
          </div>
        </CardContent>
      </Card>
    );
  }

  // Render active interview
  return (
    <div className="w-full h-full flex flex-col">
      <div className="flex-1 flex flex-col">
        <div className="grid gap-6 lg:grid-cols-[minmax(0,2.1fr)_minmax(280px,1fr)] items-start">
          {/* Left: Hero question area */}
          <div className="space-y-4">
            {/* Tier + progress header */}
            <Card className="border border-border/70 bg-gradient-to-r from-sky-50 to-indigo-50 dark:from-slate-900 dark:to-slate-950 shadow-sm">
              <CardHeader className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
                <div className="space-y-1.5">
                  <div className="inline-flex items-center gap-2 rounded-full bg-info-subtle/80 px-3 py-1 text-xs font-semibold text-info-subtle-foreground">
                    <span className="inline-flex h-2 w-2 rounded-full bg-sky-500" />
                    Tier {interviewState.currentTier} · Essential flow
                  </div>
                  <div>
                    <CardTitle className="text-xl sm:text-2xl tracking-tight text-slate-900 dark:text-slate-50">
                      Guided Interview
                    </CardTitle>
                    <CardDescription className="text-sm text-slate-600 dark:text-slate-400">
                      {interviewState.answeredQuestions} of{" "}
                      {interviewState.totalQuestions} questions answered · ~
                      {interviewState.estimatedDurationMinutes} min total
                    </CardDescription>
                  </div>
                </div>
                <div className="mt-3 sm:mt-0 flex items-center gap-4">
                  <div className="hidden sm:block text-right">
                    <p className="text-xs uppercase tracking-wide text-muted-foreground">
                      Overall progress
                    </p>
                    <p className="text-lg font-semibold text-foreground">
                      {interviewState.progressPercentage}%
                    </p>
                    <p className="text-xs text-muted-foreground">
                      {interviewState.answeredQuestions} /{" "}
                      {interviewState.totalQuestions}
                    </p>
                  </div>
                  <ProgressRing
                    current={interviewState.answeredQuestions}
                    total={interviewState.totalQuestions}
                    tier={interviewState.currentTier}
                    onQuestionSelect={
                      interviewState.isLoading ? undefined : handleJumpToQuestion
                    }
                    allQuestions={interviewState.allQuestions}
                    userTierLevel={
                      interviewState.currentTier <= 1
                        ? "STANDARD"
                        : interviewState.currentTier <= 2
                          ? "PREMIUM"
                          : "ENTERPRISE"
                    }
                    onUpgrade={
                      (() => {
                        setLockedTier(interviewState.currentTier);
                        setShowUpgradePrompt(true);
                      }) as () => void
                    }
                  />
                </div>
              </CardHeader>
            </Card>

            {/* Current question - with smooth transitions */}
            {interviewState.currentQuestion && (
              <div className="animate-in fade-in slide-in-from-right-4 duration-500">
                <QuestionCard
                  key={interviewState.currentQuestion.id}
                  question={interviewState.currentQuestion}
                  initial={
                    draftsRef.current.get(interviewState.currentQuestion.id) ?? {
                      answer:
                        interviewState.answers.get(
                          interviewState.currentQuestion.id,
                        ) ?? null,
                      problem: null,
                    }
                  }
                  onDraft={keepDraft}
                  onAnswer={handleAnswer}
                  isLoading={interviewState.isLoading}
                  answeredQuestions={interviewState.answeredQuestions}
                  totalQuestions={interviewState.totalQuestions}
                />
                {/* RA-1199: AI-suggested follow-up based on prior answers */}
                {interviewState.sessionId &&
                  (waiting || interviewState.answeredQuestions >= 3) && (
                    <AISuggestedQuestion
                      followUp={followUp}
                      onFollowUp={setFollowUp}
                      sessionId={interviewState.sessionId}
                      answeredQuestions={answersThatApply}
                      remainingQuestions={interviewState.allQuestions
                        .filter((q) => !interviewState.answers.has(q.id))
                        .map((q) => ({ questionText: q.text }))}
                      onAccept={handleAcceptAISuggestion}
                    />
                  )}
              </div>
            )}
          </div>

          {/* Right: Context & standards sidebar */}
          <div className="space-y-4">
            {/* Snapshot metrics */}
            <Card className="border border-border/70 bg-card/80 backdrop-blur-sm shadow-sm">
              <CardHeader className="pb-3">
                <CardTitle className="text-sm font-semibold tracking-wide text-muted-foreground">
                  Interview snapshot
                </CardTitle>
              </CardHeader>
              <CardContent className="grid grid-cols-2 gap-3 text-sm">
                <div>
                  <p className="text-xs text-muted-foreground">Answered</p>
                  <p className="mt-0.5 text-base font-semibold text-foreground">
                    {interviewState.answeredQuestions} /{" "}
                    {interviewState.totalQuestions}
                  </p>
                </div>
                <div>
                  <p className="text-xs text-muted-foreground">Tier</p>
                  <p className="mt-0.5 inline-flex items-center gap-1 rounded-full bg-slate-100 px-2 py-0.5 text-xs font-medium text-slate-800 dark:bg-slate-800/70 dark:text-slate-100">
                    <span className="inline-flex h-1.5 w-1.5 rounded-full bg-emerald-500" />
                    Tier {interviewState.currentTier}
                  </p>
                </div>
                <div>
                  <p className="text-xs text-muted-foreground">
                    Estimated time
                  </p>
                  <p className="mt-0.5 text-base font-semibold text-foreground">
                    ~{interviewState.estimatedDurationMinutes} min
                  </p>
                </div>
                <div>
                  <p className="text-xs text-muted-foreground">Completion</p>
                  <p className="mt-0.5 text-base font-semibold text-foreground">
                    {interviewState.progressPercentage}%
                  </p>
                </div>
              </CardContent>
            </Card>

            {/* Standards coverage */}
            {interviewState.standardsCovered.length > 0 && (
              <Card className="border border-blue-200/80 dark:border-blue-900/70 bg-blue-50/80 dark:bg-blue-950/40 shadow-sm">
                <CardHeader className="pb-3">
                  <CardTitle className="text-sm font-semibold text-blue-900 dark:text-blue-100">
                    Standards coverage
                  </CardTitle>
                  <CardDescription className="text-xs text-blue-800/80 dark:text-blue-300/80">
                    Live view of IICRC / NCC / AS references touched by this
                    interview.
                  </CardDescription>
                </CardHeader>
                <CardContent>
                  <div className="flex flex-wrap gap-2">
                    {interviewState.standardsCovered.map((std) => (
                      <span
                        key={std}
                        className="inline-flex items-center rounded-full bg-info-subtle px-2.5 py-1 text-[11px] font-medium text-info-subtle-foreground"
                      >
                        {std}
                      </span>
                    ))}
                  </div>
                </CardContent>
              </Card>
            )}
          </div>
        </div>
      </div>

      {/* Bottom navigation */}
      <BottomActionBar
        onPrevious={handlePrevious}
        onNext={() => {}} // Handled by QuestionCard
        onComplete={
          (interviewState.status as string) === "COMPLETED"
            ? handleComplete
            : undefined
        }
        canGoPrevious={
          !interviewState.isLoading &&
          interviewState.allQuestions.findIndex(
            (q) => q.id === interviewState.currentQuestion?.id,
          ) > 0
        }
        canGoNext={!!interviewState.currentQuestion}
        isComplete={(interviewState.status as string) === "COMPLETED"}
        onCancel={onCancel}
      />

      {/* Tier Gating - Upgrade Prompt — gated for iOS App Review (RA-1842) */}
      {showUpgradePrompt && lockedTier && (
        <BillingGate fallback={null}>
        <div className="fixed inset-0 bg-black/50 flex items-center justify-center z-50 p-4">
          <Card className="max-w-md w-full">
            <CardHeader>
              <div className="flex items-center gap-3">
                <div className="w-12 h-12 rounded-lg bg-gradient-to-r from-amber-500 to-orange-500 flex items-center justify-center">
                  <Lock className="text-white" size={24} />
                </div>
                <div>
                  <CardTitle>Upgrade Required</CardTitle>
                  <CardDescription>
                    Tier {lockedTier} questions are locked
                  </CardDescription>
                </div>
              </div>
            </CardHeader>
            <CardContent className="space-y-4">
              <Alert>
                <Crown className="h-4 w-4" />
                <AlertDescription>
                  To access Tier {lockedTier} questions, you need to upgrade to{" "}
                  {lockedTier <= 2 ? "Premium" : "Enterprise"} plan.
                </AlertDescription>
              </Alert>
              <div className="flex gap-2">
                <Button
                  variant="outline"
                  onClick={() => {
                    setShowUpgradePrompt(false);
                    setLockedTier(null);
                  }}
                  className="flex-1"
                >
                  Continue with Current Tier
                </Button>
                <Button
                  onClick={() => {
                    if (!isCapacitorIOS()) {
                      router.push("/dashboard/pricing?upgrade=true");
                    }
                  }}
                  className="flex-1 bg-gradient-to-r from-amber-500 to-orange-500 hover:from-amber-600 hover:to-orange-600"
                >
                  <Crown className="w-4 h-4 mr-2" />
                  Upgrade Now
                </Button>
              </div>
            </CardContent>
          </Card>
        </div>
        </BillingGate>
      )}
    </div>
  );
}
