/**
 * RA-1199 — AI Suggested Next Question
 *
 * Renders a subtle banner below the current question showing an AI-suggested
 * follow-up question derived from prior answers. User can accept (logs a
 * free-text addendum answer) or dismiss.
 *
 * Triggers after 3+ answered questions. Debounced: only re-queries when the
 * set of committed answers changes.
 */

"use client";

import React, { useEffect, useRef, useState } from "react";
import { Button } from "@/components/ui/button";
import { Sparkles, X, Loader2 } from "lucide-react";

/** A suggested follow-up, and what has been typed to it and not yet saved. */
export interface FollowUp {
  /** The same each time this suggestion is saved. */
  id: string;
  question: string;
  reasoning: string;
  open: boolean;
  text: string;
  /** New each time the text is changed. */
  edit: string;
  saving: boolean;
  error: string | null;
}

/** Whether leaving now would lose something. */
export const isUnsaved = (followUp: FollowUp | null): boolean =>
  followUp !== null && (followUp.saving || followUp.text.trim() !== "");

export interface AISuggestedQuestionProps {
  /** Kept by the page, so that it outlasts the question it was asked beside. */
  followUp: FollowUp | null;
  onFollowUp: React.Dispatch<React.SetStateAction<FollowUp | null>>;
  /** False once the interview is over: only what is waiting is shown. */
  suggesting?: boolean;
  /** The card beside it is being saved, and can be the last thing that is. */
  busy?: boolean;
  sessionId: string;
  answeredQuestions: Array<{ questionText: string; answer: unknown }>;
  remainingQuestions: Array<{ questionText: string }>;
  /** Rejects, with why, when the answer was not saved. */
  onAccept: (suggestion: {
    /** The same each time this suggestion is saved. */
    id: string;
    question: string;
    answer: string;
  }) => Promise<void>;
}

const MIN_ANSWERS = 3;

export function AISuggestedQuestion({
  followUp: suggestion,
  onFollowUp: setSuggestion,
  suggesting = true,
  busy = false,
  sessionId,
  answeredQuestions,
  remainingQuestions,
  onAccept,
}: AISuggestedQuestionProps) {
  const [isLoading, setIsLoading] = useState(false);
  const [dismissed, setDismissed] = useState<Set<string>>(new Set());
  const lastFetchKeyRef = useRef<string | null>(null);
  const abortRef = useRef<AbortController | null>(null);

  const answeredCount = answeredQuestions.length;
  // Debounce key: only refetch when the committed answer set changes.
  const fetchKey = answeredQuestions
    .map(
      (qa) =>
        `${qa.questionText}::${typeof qa.answer === "string" ? qa.answer : JSON.stringify(qa.answer ?? "")}`,
    )
    .join("|");

  // Something typed and not yet saved keeps its suggestion on the page.
  const unsaved = isUnsaved(suggestion);

  useEffect(() => {
    if (unsaved || !suggesting) return;
    if (!sessionId || answeredCount < MIN_ANSWERS) {
      setSuggestion(null);
      return;
    }
    if (lastFetchKeyRef.current === fetchKey) return;
    lastFetchKeyRef.current = fetchKey;

    if (abortRef.current) abortRef.current.abort();
    const controller = new AbortController();
    abortRef.current = controller;

    const run = async () => {
      setIsLoading(true);
      setSuggestion(null);
      try {
        const res = await fetch(`/api/interviews/${sessionId}/suggest-next`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            answeredQuestions,
            remainingQuestions,
          }),
          signal: controller.signal,
        });
        if (!res.ok) return;
        const data = await res.json();
        if (
          data?.question &&
          typeof data.question === "string" &&
          !dismissed.has(data.question)
        ) {
          setSuggestion({
            id: crypto.randomUUID(),
            question: data.question,
            reasoning: typeof data.reasoning === "string" ? data.reasoning : "",
            open: false,
            text: "",
            edit: crypto.randomUUID(),
            saving: false,
            error: null,
          });
        }
      } catch {
        // Silent: AI suggestion is non-blocking UX sugar.
      } finally {
        if (!controller.signal.aborted) setIsLoading(false);
      }
    };

    run();

    return () => {
      controller.abort();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [sessionId, fetchKey, answeredCount, unsaved, suggesting]);

  if (!unsaved && (!suggesting || answeredCount < MIN_ANSWERS)) return null;
  if (isLoading) {
    return (
      <div
        className="mt-3 flex items-center gap-2 rounded-md border border-dashed border-info-subtle-foreground/30 bg-info-subtle/60 px-3 py-2 text-xs text-info-subtle-foreground"
        role="status"
        aria-live="polite"
      >
        <Loader2 className="h-3.5 w-3.5 animate-spin" aria-hidden="true" />
        <span>AI is thinking of a follow-up…</span>
      </div>
    );
  }
  if (!suggestion) return null;
  const { open, text, saving, error: saveError } = suggestion;
  // Only this suggestion: another can have taken its place by the time it saves.
  const change = (to: Partial<FollowUp>) =>
    setSuggestion((now) => (now?.id === suggestion.id ? { ...now, ...to } : now));

  const handleDismiss = () => {
    setDismissed((prev) => new Set(prev).add(suggestion.question));
    setSuggestion(null);
  };

  const handleAccept = async () => {
    if (!text.trim()) {
      change({ open: true });
      return;
    }
    change({ saving: true, error: null });
    try {
      await onAccept({
        id: suggestion.id,
        question: suggestion.question,
        // As it was typed, like every other answer.
        answer: text,
      });
    } catch (error) {
      // What was typed stays in the box to save again.
      change({
        saving: false,
        error:
          error instanceof Error && error.message
            ? error.message
            : "Your answer was not saved. Check your connection and try again.",
      });
      return;
    }
    setSuggestion((now) => (now?.id === suggestion.id ? null : now));
  };

  return (
    <div
      className="mt-3 rounded-md border border-sky-200 bg-gradient-to-r from-sky-50 to-indigo-50 p-3 dark:border-sky-900/70 dark:from-sky-950/40 dark:to-indigo-950/40"
      role="region"
      aria-label="AI suggested follow-up question"
    >
      <div className="flex items-start gap-2">
        <Sparkles
          className="mt-0.5 h-4 w-4 flex-shrink-0 text-sky-600 dark:text-sky-300"
          aria-hidden="true"
        />
        <div className="flex-1 min-w-0">
          <p className="text-xs font-semibold uppercase tracking-wide text-sky-700 dark:text-sky-300">
            AI suggests
          </p>
          <p className="mt-0.5 text-sm font-medium text-slate-900 dark:text-slate-100">
            {suggestion.question}
          </p>
          {suggestion.reasoning && (
            <p className="mt-1 text-xs text-slate-600 dark:text-slate-400">
              {suggestion.reasoning}
            </p>
          )}

          {open && (
            <div className="mt-2">
              <label htmlFor="ai-suggestion-answer" className="sr-only">
                Your answer to the AI suggested question
              </label>
              <textarea
                id="ai-suggestion-answer"
                value={text}
                onChange={(e) =>
                  change({ text: e.target.value, edit: crypto.randomUUID() })
                }
                readOnly={saving || busy}
                rows={2}
                placeholder="Type your answer…"
                className="w-full rounded-md border border-slate-300 bg-white px-2 py-1.5 text-sm text-slate-900 focus:border-sky-500 focus:outline-none focus:ring-1 focus:ring-sky-500 dark:border-slate-700 dark:bg-slate-900 dark:text-slate-100"
              />
            </div>
          )}

          {saveError && (
            <p role="alert" className="mt-1 text-xs text-red-700 dark:text-red-300">
              {saveError}
            </p>
          )}

          <div className="mt-2 flex flex-wrap items-center gap-2">
            <Button
              type="button"
              size="sm"
              variant="default"
              onClick={() => void handleAccept()}
              disabled={saving || busy}
              className="h-7 px-2.5 text-xs"
            >
              {open ? "Save answer" : "Answer this"}
            </Button>
            <Button
              type="button"
              size="sm"
              variant="ghost"
              onClick={handleDismiss}
              disabled={saving || busy}
              className="h-7 px-2 text-xs text-slate-600 hover:text-slate-900 dark:text-slate-400 dark:hover:text-slate-100"
            >
              <X className="mr-1 h-3 w-3" aria-hidden="true" />
              Dismiss
            </Button>
          </div>
        </div>
      </div>
    </div>
  );
}
