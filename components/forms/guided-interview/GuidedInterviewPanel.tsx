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
import toast from "react-hot-toast";
import { Button } from "@/components/ui/button";
import { AlertCircle, Loader2, CheckCircle2, Lock, Crown } from "lucide-react";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { QuestionCard, type AnswerDraft } from "./QuestionCard";
import { ProgressRing, tierOf } from "./ProgressRing";
import { BottomActionBar } from "./BottomActionBar";
import { AISuggestedQuestion, isUnsaved, type FollowUp } from "./AISuggestedQuestion";
import type { Question } from "@/lib/interview";
import { answerProblem, answerText, isAnswered, isBlank } from "@/lib/interview/answer-value";
import { isQuestionShown, sameAnswer, sameAnswerTo } from "@/lib/interview/conditions";
import { apiErrorMessage } from "@/lib/api-error-message";
import { startAttempt } from "@/lib/interview/device-copies";
import { unsavedAnswers, type UnsavedAnswer } from "./unsaved-answers";

/** What an accepted AI follow-up is saved under. */
const FOLLOW_UP_PREFIX = "ai-suggestion-";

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
  /** COMPLETED is when there is nothing left to ask. */
  status: "STARTED" | "IN_PROGRESS" | "COMPLETED" | "ERROR";
  /** Whether it is saved as finished. */
  finished: boolean;
  /** Goes up when the card has to be drawn again with a newer saved answer. */
  drawn: number;
}

/** The progress the server counted, which is the one that is saved. */
interface SavedProgress {
  totalAnswered: number;
  totalQuestions: number;
  progressPercentage: number;
  /** Which answer this now is. Sent back with a correction to it. */
  revision: string;
  /** The whole interview as it is now, whichever page changed it. */
  session: SavedInterview;
}

/** An interview as it is saved, whoever saved it. */
interface SavedInterview {
  id: string;
  userId: string;
  formTemplateId: string;
  reportId?: string | null;
  status: string;
  startedAt?: string | null;
  completedAt?: string | null;
  responses?: SavedAnswer[];
  ruledOut?: SavedAnswer[];
  /** The questions it still asks. One can be withdrawn while it is open. */
  asks?: string[];
  /** The business's own among them. One can be brought back while it is open. */
  own?: Question[];
  /** As the server counts it. A reply kept from before it was sent has none. */
  progress?: { answered: number; total: number; percentage: number };
}
interface SavedAnswer extends InterviewQuestionAnswer {
  revision: string;
}

/** The interview asked for is not there, so there is nothing to carry on with. */
class InterviewMissingError extends Error {}

const SAFE = "Your saved answers are safe.";

/** The reply was lost or cut short, which does not say that nothing was saved. */
const MAYBE_SAVED =
  "We could not tell whether your answer was saved. Check your connection, then send it again. Sending it twice does no harm.";

/** Long enough for a slow connection, and not for ever. */
const WAIT_MS = 30_000;

async function readInterview(sessionId: string, signal: AbortSignal): Promise<SavedInterview> {
  const response = await fetch(`/api/interviews/${sessionId}`, { signal });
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
  /** Told which interview is open, and the report it is saved with. */
  onOpened?: (interview: {
    sessionId: string;
    reportId: string | null;
    userId: string;
  }) => void;
  /**
   * RA-1213: emitted whenever the answers map changes (on answer submit or
   * session restore). Parent uses this to drive the debounced autosave +
   * "All changes saved" indicator and the localStorage fallback.
   */
  onAnswersChange?: (payload: {
    sessionId: string;
    answers: InterviewQuestionAnswer[];
  }) => void;
  /**
   * Told whether anything entered is still to be saved, and whether only this
   * open page has it, so that reloading would lose it.
   */
  onUnsavedChange?: (unsaved: boolean, onlyHere: boolean) => void;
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
  onOpened,
  onAnswersChange,
  onUnsavedChange,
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
    finished: false,
    drawn: 0,
  });

  const startTimeRef = useRef<number | null>(null);
  const endTimeRef = useRef<number | null>(null);
  /** What was entered on a card and not saved, by question. */
  const draftsRef = useRef(new Map<string, UnsavedAnswer>());
  /** The follow-up as it is now, for a reply that arrives after it changed. */
  const followUpRef = useRef<FollowUp | null>(null);
  /** Whose interview it is, which is where those are kept when this page is left. */
  const whoseRef = useRef<SavedInterview | null>(null);
  /** The answers and questions as they are now. */
  const answersRef = useRef<Map<string, unknown>>(new Map());
  const questionsRef = useRef<Question[]>([]);
  /** Every question it was opened with, whatever became of them since. */
  const openedWithRef = useRef<Question[]>([]);
  /** What each question was called when it was answered. */
  const textsRef = useRef(new Map<string, string>());
  /** Questions whose last save went unanswered: what is saved now is not known. */
  const unsureRef = useRef(new Set<string>());
  /** The interview as it was last read, for a card that had to wait for its own. */
  const lastReadRef = useRef<Pick<
    InterviewState,
    | "answers"
    | "allQuestions"
    | "answeredQuestions"
    | "totalQuestions"
    | "progressPercentage"
    | "finished"
  > | null>(null);
  /** Ends when the page is left. A reply after that changes nothing on a page. */
  const lifeRef = useRef(new AbortController());
  /** Saves go one at a time, so each reply is newer than the one before it. */
  const lastSaveRef = useRef<Promise<unknown>>(Promise.resolve());
  /** An answer is on its way, so the card it came from stays. */
  const savingRef = useRef(false);
  /** The answers last passed on. A page that only opened has none to save. */
  const passedOnRef = useRef("");
  /** The newest saved answer this page knows of to each question. */
  const revisionsRef = useRef(new Map<string, string>());
  /** The saved answer each card was opened over, which can be an older one. */
  const seenRef = useRef(new Map<string, string | null>());
  const openingRef = useRef(false);
  /** This device would not keep what is unsaved, so a reload would lose it. */
  const onlyHereRef = useRef(false);

  useEffect(() => {
    const life = new AbortController();
    lifeRef.current = life;
    const beforeLeaving = (event: BeforeUnloadEvent) => {
      if (onlyHereRef.current) event.preventDefault();
    };
    window.addEventListener("beforeunload", beforeLeaving);
    return () => {
      life.abort();
      window.removeEventListener("beforeunload", beforeLeaving);
    };
  }, []);

  /** Whether anything entered is still to be saved, besides this question. */
  const moreToSave = useCallback(
    (answers: Map<string, unknown>, except?: string) =>
      questionsRef.current.some(
        (q) =>
          q.id !== except &&
          draftsRef.current.has(q.id) &&
          isQuestionShown(q, (field) => answers.get(field)),
      ),
    [],
  );

  const keepUnsaved = useCallback(() => {
    if (!whoseRef.current || lifeRef.current.signal.aborted) return;
    onlyHereRef.current = !unsavedAnswers.write(whoseRef.current, {
      answers: draftsRef.current,
      followUp: followUpRef.current,
    });
    onUnsavedChange?.(
      isUnsaved(followUpRef.current) || moreToSave(answersRef.current),
      onlyHereRef.current,
    );
  }, [moreToSave, onUnsavedChange]);
  useEffect(() => {
    followUpRef.current = followUp;
    keepUnsaved();
  }, [followUp, interviewState.answers, keepUnsaved]);

  // RA-1213: notify parent whenever answers change so it can autosave + show indicator.
  useEffect(() => {
    if (!onAnswersChange) return;
    if (!interviewState.sessionId) return;
    if (interviewState.answers.size === 0) return;
    const now = JSON.stringify([...interviewState.answers]);
    if (now === passedOnRef.current) return;
    passedOnRef.current = now;
    const payload: InterviewQuestionAnswer[] = Array.from(
      interviewState.answers.entries(),
    ).map(([questionId, answer]) => {
      const q = interviewState.allQuestions.find((qq) => qq.id === questionId);
      // In the words it was answered in, which can have been changed since.
      const questionText = textsRef.current.get(questionId) ?? q?.text ?? "";
      return { questionId, questionText, answer };
    });
    onAnswersChange({ sessionId: interviewState.sessionId, answers: payload });
  }, [
    interviewState.answers,
    interviewState.sessionId,
    interviewState.allQuestions,
    onAnswersChange,
  ]);

  /**
   * Take the answers as they are saved now, which another page can have
   * changed. Gives how far through they are.
   */
  const takeSaved = useCallback((saved: SavedInterview) => {
    const { asks } = saved;
    const known = new Set(openedWithRef.current.map((q) => q.id));
    openedWithRef.current = [
      ...openedWithRef.current,
      ...(saved.own ?? []).filter((q) => !known.has(q.id)),
    ];
    const questions = asks
      ? openedWithRef.current.filter((q) => asks.includes(q.id))
      : openedWithRef.current;
    questionsRef.current = questions;
    const answers = new Map<string, any>();
    const followUps: InterviewQuestionAnswer[] = [];
    revisionsRef.current.clear();
    for (const given of [...(saved.responses ?? []), ...(saved.ruledOut ?? [])]) {
      const { questionId, answer, revision } = given;
      revisionsRef.current.set(questionId, revision);
      if (given.questionText) textsRef.current.set(questionId, given.questionText);
      if (String(questionId).startsWith(FOLLOW_UP_PREFIX)) {
        followUps.push({ questionId, questionText: given.questionText, answer });
        continue;
      }
      if (!isAnswered(answer)) continue;
      const question = questions.find((q) => q.id === questionId);
      const problem = question ? answerProblem(question, answer) : null;
      if (!problem) {
        answers.set(questionId, answer);
      } else if (!draftsRef.current.has(questionId)) {
        // No answer to this question, though it was once saved as one. It is
        // asked again, showing what was there.
        draftsRef.current.set(questionId, {
          answer,
          problem: `The answer saved here needs correcting: ${answerText(questionId, answer)}. ${problem}`,
          seen: revision,
          asSaved: true,
          edit: crypto.randomUUID(),
        });
      }
    }
    answersRef.current = answers;
    setAiAddenda(followUps);

    const time = (value?: string | null) => (value ? Date.parse(value) || null : null);
    startTimeRef.current = time(saved.startedAt) ?? startTimeRef.current ?? Date.now();
    endTimeRef.current = time(saved.completedAt);

    // The same questions as someone who never left would be asked.
    const shown = questions.filter((q) =>
      isQuestionShown(q, (field) => answers.get(field)),
    );
    const answered = shown.filter((q) => answers.has(q.id)).length;
    const progress = saved.progress ?? {
      answered,
      total: shown.length,
      percentage: shown.length > 0 ? Math.round((answered / shown.length) * 100) : 0,
    };
    const read = {
      answers,
      allQuestions: questions,
      answeredQuestions: progress.answered,
      totalQuestions: progress.total,
      progressPercentage: progress.percentage,
      finished: saved.status === "COMPLETED",
    };
    lastReadRef.current = read;
    return read;
  }, []);

  /** Whether a question is waiting: for an answer, or for one entered to be saved. */
  const waitsFor = useCallback(
    (q: Question, answers: Map<string, unknown>) =>
      (!answers.has(q.id) || draftsRef.current.has(q.id)) &&
      isQuestionShown(q, (field) => answers.get(field)),
    [],
  );

  /** Start an interview, or open again the one with this id. */
  const openInterview = async (id?: string) => {
    if (openingRef.current) return;
    openingRef.current = true;
    const left = lifeRef.current.signal;
    setInterviewState((prev) => ({ ...prev, isLoading: true, error: null }));
    const controller = new AbortController();
    const stop = () => controller.abort();
    const timeout = setTimeout(stop, WAIT_MS);
    left.addEventListener("abort", stop);
    try {
      let body: string;
      let attempt: ReturnType<typeof startAttempt> | null = null;
      if (id) {
        const { formTemplateId: startedFrom } = await readInterview(id, controller.signal);
        // It has its own questions, whatever the link says of the job.
        body = JSON.stringify({ formTemplateId: startedFrom, resumeSessionId: id });
      } else {
        body = JSON.stringify({
          formTemplateId,
          jobType,
          postcode,
          experienceLevel,
          reportId: reportId || undefined,
        });
        attempt = startAttempt(body);
      }
      const response = await fetch("/api/forms/interview/start", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          ...(attempt ? { "Idempotency-Key": attempt.key } : {}),
        },
        body,
        signal: controller.signal,
      });
      const data = await response.json().catch(() => null);
      // Another interview can be on the page by now, and this one is not lost:
      // the same attempt opens it again.
      if (left.aborted) return;
      // These say that it can't be started like this, so the next try is a new
      // attempt. Anything else says nothing about an earlier try, whose answer
      // can have been lost after it was started.
      if ([400, 404, 422].includes(response.status)) attempt?.done();
      const saved: SavedInterview | undefined = data?.session;
      const everyQuestion: Question[] = data?.tieredQuestions
        ? (Object.values(data.tieredQuestions).flat() as Question[])
        : [];
      if (!response.ok || !saved || everyQuestion.length === 0) {
        if (id) {
          const why = [400, 403, 404, 409, 422].includes(response.status)
            ? apiErrorMessage(data)
            : null;
          throw new Error(
            `The questions could not be opened. ${SAFE} ${why ?? "Check your connection and try again."}`,
          );
        }
        throw new Error(
          `Failed to start interview: ${apiErrorMessage(data) || "Check your connection and try again."}`,
        );
      }
      attempt?.done();
      onOpened?.({
        sessionId: saved.id,
        reportId: saved.reportId ?? null,
        userId: saved.userId,
      });
      if (!id) {
        // So that coming back to this page carries on with this interview.
        const url = new URL(window.location.href);
        url.searchParams.set("sessionId", saved.id);
        window.history.replaceState({}, "", url.toString());
      }

      whoseRef.current = saved;
      openedWithRef.current = everyQuestion;
      unsureRef.current.clear();
      const kept = unsavedAnswers.read(saved);
      for (const [questionId, draft] of kept.answers) {
        if (!draftsRef.current.has(questionId)) draftsRef.current.set(questionId, draft);
        // Its answer can still arrive, so what is saved now may not be for long.
        if (draft.sent) unsureRef.current.add(questionId);
      }
      if (kept.followUp) setFollowUp((now) => now ?? kept.followUp);

      const read = takeSaved(saved);
      passedOnRef.current = JSON.stringify([...read.answers]);
      const asked = read.allQuestions;
      const next = asked.find((q) => waitsFor(q, read.answers)) ?? null;
      setMissing(false);
      setInterviewState((prev) => ({
        ...prev,
        ...read,
        sessionId: saved.id,
        currentTier: tierOf(next),
        currentQuestion: next ?? asked[asked.length - 1] ?? null,
        tieredQuestions: data.tieredQuestions,
        estimatedDurationMinutes: data.estimatedDuration || 10,
        standardsCovered: data.standardsCovered || [],
        isLoading: false,
        status: next ? "IN_PROGRESS" : "COMPLETED",
      }));
    } catch (error) {
      if (left.aborted) return;
      console.error("[interview] could not be opened:", error);
      setMissing(error instanceof InterviewMissingError);
      setInterviewState((prev) => ({
        ...prev,
        isLoading: false,
        status: "ERROR",
        error:
          error instanceof Error && error.name !== "AbortError"
            ? error.message
            : "Request timed out. Please try again.",
      }));
    } finally {
      clearTimeout(timeout);
      left.removeEventListener("abort", stop);
      if (left === lifeRef.current.signal) openingRef.current = false;
    }
  };

  useEffect(() => {
    openingRef.current = false;
    void openInterview(resumeSessionId);
    // Once: the page gives another interview a panel of its own.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const currentId = interviewState.currentQuestion?.id;
  const { drawn } = interviewState;
  useEffect(() => {
    // Something already entered on this card was entered over what was there then.
    if (currentId && !draftsRef.current.has(currentId)) {
      seenRef.current.set(currentId, revisionsRef.current.get(currentId) ?? null);
    }
  }, [currentId, drawn]);

  /**
   * The page with the answers as they are saved now. Another page can have
   * ruled out the question on it, or brought one in, and then it moves to the
   * next one waiting. What was typed on the one left is kept with the rest.
   */
  const settle = useCallback((
    prev: InterviewState,
    read: ReturnType<typeof takeSaved>,
  ): InterviewState => {
    const now = { ...prev, ...read };
    const current = prev.currentQuestion;
    const asking = prev.status === "IN_PROGRESS" && current !== null;
    if (
      asking &&
      // An answer is on its way from this card, which says what became of it.
      (savingRef.current ||
        (read.allQuestions.includes(current) &&
          isQuestionShown(current, (field) => read.answers.get(field))))
    ) {
      // Nothing was entered over it, so the card shows what is saved now.
      const changed =
        !savingRef.current &&
        !draftsRef.current.has(current.id) &&
        (revisionsRef.current.get(current.id) ?? null) !==
          (seenRef.current.get(current.id) ?? null);
      return changed ? { ...now, drawn: prev.drawn + 1 } : now;
    }
    const waits = (q: Question) => waitsFor(q, read.answers);
    const place = asking ? prev.allQuestions.indexOf(current) : -1;
    const next =
      prev.allQuestions
        .slice(place + 1)
        .find((q) => read.allQuestions.includes(q) && waits(q)) ??
      read.allQuestions.find(waits);
    if (!next) return { ...now, status: "COMPLETED" };
    return { ...now, status: "IN_PROGRESS", currentQuestion: next, currentTier: tierOf(next) };
  }, [waitsFor]);

  /**
   * Save one answer. When somebody has answered it differently since this card
   * was opened, nothing is saved and both stay visible: sending again replaces
   * the other one.
   */
  const saveAnswer = useCallback(
    async (
      questionId: string,
      answer: unknown,
      replaces: string | null,
      extra: { moreToSave: boolean; followUpQuestion?: string },
    ): Promise<SavedProgress> => {
      // Leaving the page does not stop it: it is still to be saved.
      const controller = new AbortController();
      const timeout = setTimeout(() => controller.abort(), WAIT_MS);
      let response: Response;
      let data: any;
      try {
        response = await fetch("/api/forms/interview/answer", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            sessionId: interviewState.sessionId,
            questionId,
            answer,
            replaces,
            ...extra,
          }),
          signal: controller.signal,
        });
        data = await response.json().catch(() => null);
      } catch {
        unsureRef.current.add(questionId);
        throw new Error(MAYBE_SAVED);
      } finally {
        clearTimeout(timeout);
      }
      const current: SavedInterview | null = Array.isArray(data?.session?.responses)
        ? data.session
        : null;
      if (response.status === 409 && data?.current && current) {
        // Whoever answered this can have answered others too. Each card still
        // has to be told about its own.
        const read = takeSaved(current);
        setInterviewState((prev) => settle(prev, read));
        unsureRef.current.delete(questionId);
        seenRef.current.set(questionId, data.current.revision);
        const draft = draftsRef.current.get(questionId);
        if (draft) draft.seen = data.current.revision;
        throw new Error(
          `This question was already answered: ${answerText(questionId, data.current.answer)}. Yours is not saved. To replace that answer with yours, save it again.`,
        );
      }
      if (response.status >= 400 && response.status < 500) {
        if (current) {
          // Refused because of what another page changed, and this is how it is now.
          const read = takeSaved(current);
          setInterviewState((prev) => settle(prev, read));
        }
        throw new Error(
          apiErrorMessage(data) ||
            "Your answer was not saved. Check your connection and try again.",
        );
      }
      // Only the server's own account of it says that it was saved.
      if (
        !response.ok ||
        typeof data?.revision !== "string" ||
        !data.revision ||
        typeof data.totalAnswered !== "number" ||
        typeof data.totalQuestions !== "number" ||
        typeof data.progressPercentage !== "number" ||
        !current ||
        // And it has this answer in it, whether or not it still applies.
        ![...(current.responses ?? []), ...(current.ruledOut ?? [])].some(
          (given) => given.questionId === questionId && given.revision === data.revision,
        )
      ) {
        unsureRef.current.add(questionId);
        throw new Error(MAYBE_SAVED);
      }
      unsureRef.current.delete(questionId);
      return data;
    },
    [interviewState.sessionId, settle, takeSaved],
  );

  /** What was saved, with the progress the server counted. */
  const takeProgress = useCallback(
    (progress: SavedProgress) => ({
      ...takeSaved(progress.session),
      answeredQuestions: progress.totalAnswered,
      totalQuestions: progress.totalQuestions,
      progressPercentage: progress.progressPercentage,
    }),
    [takeSaved],
  );

  /** Runs a save once the one before it has been answered. */
  const inTurn = <T,>(save: () => Promise<T>): Promise<T> => {
    const mine = lastSaveRef.current.then(save);
    lastSaveRef.current = mine.catch(() => {});
    return mine;
  };

  /** Whether the page was left while this was being saved. */
  const leftBefore = (questionId: string, edit: string | undefined): boolean => {
    if (!lifeRef.current.signal.aborted) return false;
    if (whoseRef.current && edit !== undefined) {
      unsavedAnswers.saved(whoseRef.current, questionId, edit);
    }
    return true;
  };

  /**
   * Record answer and get next question
   */
  const handleAnswer = async (answer: unknown) => {
    const { currentQuestion, sessionId } = interviewState;
    if (!currentQuestion || !sessionId) return;
    const questionId = currentQuestion.id;
    const draft = draftsRef.current.get(questionId);

    savingRef.current = true;
    if (draft) {
      // For a page opened again before this is answered.
      draft.sent = true;
      keepUnsaved();
    }
    setInterviewState((prev) => ({ ...prev, isLoading: true }));
    try {
      const progress = await inTurn(() =>
        saveAnswer(
          questionId,
          answer,
          (draft ? draft.seen : seenRef.current.get(questionId)) ?? null,
          {
            moreToSave:
              isUnsaved(followUpRef.current) ||
              moreToSave(new Map(answersRef.current).set(questionId, answer), questionId),
          },
        ),
      );
      if (leftBefore(questionId, draft?.edit)) return;
      draftsRef.current.delete(questionId);
      const read = takeProgress(progress);
      const questions = read.allQuestions;
      keepUnsaved();

      const waits = (q: Question) => waitsFor(q, read.answers);
      const place = questions.findIndex((q) => q.id === questionId);
      const skip = currentQuestion.skipLogic?.find((rule) =>
        sameAnswer(answer, rule.answerValue),
      );
      // The next one still to be answered, then back for any that a jump
      // ahead, a changed answer or an unsaved one left open.
      const next =
        questions.find((q) => q.id === skip?.nextQuestionId && waits(q)) ??
        questions.slice(place + 1).find(waits) ??
        questions.find(waits) ??
        null;
      if (!next) endTimeRef.current ??= Date.now();

      setInterviewState((prev) => ({
        ...prev,
        ...read,
        currentQuestion: next,
        currentTier: tierOf(next),
        error: null,
        status: next ? "IN_PROGRESS" : "COMPLETED",
        isLoading: false,
      }));
    } catch (error) {
      // The card waited for this. Another answer can have ruled it out since.
      savingRef.current = false;
      const read = lastReadRef.current;
      const gone =
        read !== null &&
        !(
          read.allQuestions.includes(currentQuestion) &&
          isQuestionShown(currentQuestion, (field) => read.answers.get(field))
        );
      setInterviewState((prev) => {
        const now = { ...prev, isLoading: false };
        return gone ? settle(now, read) : now;
      });
      if (gone && error instanceof Error) toast.error(error.message);
      // The card keeps what was entered and says why it was not saved.
      throw error;
    } finally {
      savingRef.current = false;
    }
  };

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

      // Can only jump to questions we've passed or already answered, and not to
      // one the answers rule out.
      if (
        question &&
        questionIndex <= currentIndex &&
        isQuestionShown(question, (field) => interviewState.answers.get(field))
      ) {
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
        : [
            {
              questionId,
              questionText: textsRef.current.get(questionId) ?? q?.text ?? "",
              answer,
            },
          ];
    },
  );
  // Entered for a question that is no longer asked, so there is no card to
  // save it from. It is shown, to be copied, before finishing forgets it.
  const leftOver = [...draftsRef.current].filter(
    ([questionId, draft]) =>
      !draft.asSaved &&
      !isBlank(draft.answer) &&
      !interviewState.allQuestions.some(
        (q) =>
          q.id === questionId &&
          isQuestionShown(q, (field) => interviewState.answers.get(field)),
      ),
  );
  // Finishing waits for a follow-up being saved, or one typed and not saved.
  const waiting = isUnsaved(followUp);
  const handleComplete = () => {
    if (waiting) return;
    // Anything entered for a question that no longer applies is kept until it
    // is saved as finished: another page can have brought that question back.
    // RA-1199: append AI-suggested follow-ups the technician accepted.
    onComplete?.([...answersThatApply, ...aiAddenda], interviewState.sessionId);
  };

  /**
   * RA-1199: accept an AI-suggested follow-up as a free-text addendum. The
   * suggestion keeps its id, so saving it again never adds a second one.
   */
  const handleAcceptAISuggestion = async (s: {
    id: string;
    question: string;
    answer: string;
  }) => {
    const questionId = `${FOLLOW_UP_PREFIX}${s.id}`;
    const edit = followUpRef.current?.edit;
    const progress = await inTurn(() =>
      saveAnswer(
        questionId,
        s.answer,
        // Only an answer shown beside this one is replaced by it.
        seenRef.current.get(questionId) ?? null,
        { moreToSave: moreToSave(answersRef.current), followUpQuestion: s.question },
      ),
    );
    if (leftBefore(questionId, edit)) return;
    const read = takeProgress(progress);
    setInterviewState((prev) => settle(prev, read));
  };

  const keepDraft = (draft: AnswerDraft) => {
    const question = interviewState.currentQuestion;
    if (!question || lifeRef.current.signal.aborted) return;
    const saved = interviewState.answers.get(question.id);
    const asSaved =
      !draft.problem && saved !== undefined && sameAnswerTo(question.type, saved, draft.answer);
    const earlier = draftsRef.current.get(question.id);
    const seen = (earlier ? earlier.seen : seenRef.current.get(question.id)) ?? null;
    // Clearing a saved answer is a change too. It can't be saved as it is, so
    // the card says what is still saved and offers to put it back.
    // After a save that went unanswered, that is not known to be what is saved.
    if (
      !unsureRef.current.has(question.id) &&
      (asSaved || (isBlank(draft.answer) && saved === undefined))
    ) {
      draftsRef.current.delete(question.id);
      seenRef.current.set(question.id, seen);
    } else {
      draftsRef.current.set(question.id, {
        ...draft,
        seen,
        asked: question.text,
        sent: unsureRef.current.has(question.id),
        edit: crypto.randomUUID(),
      });
    }
    keepUnsaved();
  };

  // The same interview, when it is one somebody came back to.
  const tryAgain = () =>
    void openInterview(missing ? undefined : interviewState.sessionId || resumeSessionId);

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
                {interviewState.finished ? "Interview Complete" : "All questions answered"}
              </CardTitle>
              <CardDescription className="text-sm text-slate-600 dark:text-slate-400">
                {interviewState.finished
                  ? "All questions answered. Review your answers below or open the full summary."
                  : "Your answers are saved. Finish the interview when you are ready."}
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
                {interviewState.progressPercentage}%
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

          {leftOver.length > 0 && (
            <Alert>
              <AlertCircle className="h-4 w-4" />
              <AlertDescription>
                <p className="font-medium">
                  What you entered here was not saved, because the interview no
                  longer asks for it. Copy anything you need before you finish.
                </p>
                <dl className="mt-2 space-y-2">
                  {leftOver.map(([questionId, draft]) => (
                    <div key={questionId}>
                      <dt>
                        {draft.asked ??
                          textsRef.current.get(questionId) ??
                          "A question that is no longer asked"}
                      </dt>
                      <dd className="select-text whitespace-pre-wrap break-words">
                        {answerText(questionId, draft.answer)}
                      </dd>
                    </div>
                  ))}
                </dl>
              </AlertDescription>
            </Alert>
          )}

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
              {interviewState.finished ? "View full summary" : "Finish and view full summary"}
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

  const shownQuestions = interviewState.allQuestions.filter((q) =>
    isQuestionShown(q, (field) => interviewState.answers.get(field)),
  );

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
                    isAsked={(q) => shownQuestions.includes(q)}
                    onUpgrade={(tier) => {
                      setLockedTier(tier);
                      setShowUpgradePrompt(true);
                    }}
                  />
                </div>
              </CardHeader>
            </Card>

            {/* Current question - with smooth transitions */}
            {interviewState.currentQuestion && (
              <div className="animate-in fade-in slide-in-from-right-4 duration-500">
                <QuestionCard
                  key={`${interviewState.currentQuestion.id}:${interviewState.drawn}`}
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
                  saved={
                    unsureRef.current.has(interviewState.currentQuestion.id)
                      ? undefined
                      : interviewState.answers.get(interviewState.currentQuestion.id)
                  }
                  onDraft={keepDraft}
                  onAnswer={handleAnswer}
                  questionNumber={shownQuestions.indexOf(interviewState.currentQuestion) + 1}
                  totalQuestions={shownQuestions.length}
                  progressPercentage={interviewState.progressPercentage}
                />
                {/* RA-1199: AI-suggested follow-up based on prior answers */}
                {interviewState.sessionId &&
                  (waiting || interviewState.answeredQuestions >= 3) && (
                    <AISuggestedQuestion
                      followUp={followUp}
                      onFollowUp={setFollowUp}
                      busy={interviewState.isLoading}
                      sessionId={interviewState.sessionId}
                      answeredQuestions={answersThatApply}
                      remainingQuestions={shownQuestions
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
        canGoPrevious={
          !interviewState.isLoading &&
          interviewState.allQuestions.findIndex(
            (q) => q.id === interviewState.currentQuestion?.id,
          ) > 0
        }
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
