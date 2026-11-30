"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { MessageCircle, X, Loader2, RotateCcw } from "lucide-react";
import { cn } from "@/lib/utils";
import {
  followUpQuestionsForContext,
  suggestedQuestionsForContext,
} from "@/lib/portal/concierge/grounding";
import type { ConciergePageContext } from "@/lib/portal/concierge/types";
import { clientPortalPanelPadding } from "@/lib/portal/client-portal-theme";
import {
  getStoredClientSession,
  portalFetch,
} from "@/lib/portal/client-session";
import { ConciergeMessageContent } from "@/components/portal/ConciergeMessageContent";
import { PORTAL_PATHS } from "@/lib/portal/recovery-paths";
import { isClientConciergeUiEnabled } from "@/lib/portal/concierge/feature-flags";
import Link from "next/link";

type Message = { role: "user" | "assistant"; content: string };

const MAX_CONVERSATION_TURNS = 24;

type Props = {
  pageContext: ConciergePageContext;
  helpArticleSlug?: string;
  brandName?: string | null;
  className?: string;
};

export function PortalConcierge({
  pageContext,
  helpArticleSlug,
  brandName,
  className,
}: Props) {
  const [open, setOpen] = useState(false);
  const [messages, setMessages] = useState<Message[]>([]);
  const [input, setInput] = useState("");
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [lastFailedUserText, setLastFailedUserText] = useState<string | null>(
    null,
  );
  const inputRef = useRef<HTMLInputElement>(null);
  const dialogRef = useRef<HTMLDivElement>(null);

  const signedIn = useMemo(() => Boolean(getStoredClientSession()), [open]);

  const suggestions = useMemo(
    () => suggestedQuestionsForContext(pageContext),
    [pageContext],
  );

  const followUps = useMemo(
    () => followUpQuestionsForContext(pageContext),
    [pageContext],
  );

  useEffect(() => {
    if (open) {
      const t = window.setTimeout(() => inputRef.current?.focus(), 120);
      return () => window.clearTimeout(t);
    }
  }, [open]);

  const send = useCallback(
    async (text: string, options?: { retry?: boolean }) => {
      const trimmed = text.trim();
      if (!trimmed || loading) return;

      const last = messages[messages.length - 1];
      const isRetry =
        options?.retry === true &&
        last?.role === "user" &&
        last.content === trimmed;

      const payloadMessages: Message[] = isRetry
        ? messages
        : [...messages, { role: "user", content: trimmed }];

      if (payloadMessages.length > MAX_CONVERSATION_TURNS) {
        setError(
          "This conversation is getting long. Refresh the page or browse Help articles for more detail.",
        );
        return;
      }

      setLoading(true);
      setError(null);
      setLastFailedUserText(null);

      if (!isRetry) {
        setMessages(payloadMessages);
        setInput("");
      }

      try {
        const res = await portalFetch("/api/portal/concierge/chat", {
          method: "POST",
          headers: { "content-type": "application/json" },
          credentials: "include",
          body: JSON.stringify({
            messages: payloadMessages,
            pageContext,
            helpArticleSlug,
            brandName: brandName?.trim() || undefined,
          }),
        });

        const data = (await res.json()) as {
          response?: string;
          error?: string | { code?: string; message?: string };
        };

        if (!res.ok) {
          const envelope = data.error;
          const msg =
            typeof envelope === "string"
              ? envelope
              : envelope?.message ??
                (res.status === 429
                  ? "Too many questions in a short time. Please wait a few minutes or read Help articles."
                  : "Something went wrong. Try again.");
          setError(msg);
          setLastFailedUserText(trimmed);
          return;
        }

        if (data.response) {
          setMessages((prev) => [
            ...prev,
            { role: "assistant", content: data.response! },
          ]);
        }
      } catch {
        setError("Network error. Check your connection and try again.");
        setLastFailedUserText(trimmed);
      } finally {
        setLoading(false);
      }
    },
    [brandName, helpArticleSlug, loading, messages, pageContext],
  );

  const retryLast = useCallback(() => {
    if (lastFailedUserText) void send(lastFailedUserText, { retry: true });
  }, [lastFailedUserText, send]);

  if (!isClientConciergeUiEnabled()) {
    return null;
  }

  return (
    <div
      className={cn(
        "fixed bottom-4 right-4 z-50 flex flex-col items-end gap-2 sm:bottom-6 sm:right-6",
        className,
      )}
    >
      {open && (
        <div
          ref={dialogRef}
          className={cn(
            "w-[min(100vw-2rem,24rem)] rounded-2xl border border-white/15 bg-slate-950/95 shadow-2xl backdrop-blur-md",
            clientPortalPanelPadding,
          )}
          role="dialog"
          aria-modal="true"
          aria-label="Client portal help concierge"
        >
          <div className="mb-3 flex items-center justify-between gap-2">
            <div>
              <p className="text-sm font-semibold text-white">Help concierge</p>
              <p className="text-[11px] text-slate-400">
                Guided answers · contact your restoration team for urgent job
                issues
              </p>
              {signedIn ? (
                <p className="mt-0.5 text-[10px] text-slate-500">
                  Signed in — answers can mention your report list when relevant.
                </p>
              ) : null}
            </div>
            <button
              type="button"
              onClick={() => setOpen(false)}
              className="rounded-lg p-2 text-slate-400 hover:bg-white/5 hover:text-white"
              aria-label="Close concierge"
            >
              <X className="h-4 w-4" />
            </button>
          </div>

          <ConciergeMessagePane
            messages={messages}
            suggestions={suggestions}
            followUps={followUps}
            loading={loading}
            error={error}
            onSuggestion={send}
            onRetry={retryLast}
            lastFailedUserText={lastFailedUserText}
          />

          <p className="mt-2 text-[10px] text-slate-500">
            Prefer articles?{" "}
            <Link href={PORTAL_PATHS.help} className="text-brand-harbour-300 hover:underline">
              Client help
            </Link>
            {" · "}
            <Link
              href={PORTAL_PATHS.recovery}
              className="text-brand-harbour-300 hover:underline"
            >
              Recover access
            </Link>
          </p>

          <form
            className="mt-3 flex gap-2"
            onSubmit={(e) => {
              e.preventDefault();
              void send(input);
            }}
          >
            <label className="sr-only" htmlFor="portal-concierge-input">
              Ask a question
            </label>
            <input
              ref={inputRef}
              id="portal-concierge-input"
              value={input}
              onChange={(e) => setInput(e.target.value)}
              disabled={loading}
              placeholder="Ask about access, reports, approvals…"
              className="min-h-[44px] flex-1 rounded-lg border border-white/10 bg-slate-900/80 px-3 text-sm text-white placeholder:text-slate-500 focus:border-brand-harbour-400/40 focus:outline-none"
              maxLength={2000}
              autoComplete="off"
            />
            <button
              type="submit"
              disabled={loading || !input.trim()}
              className="inline-flex min-h-[44px] min-w-[44px] items-center justify-center rounded-lg bg-brand-harbour-600 px-3 text-white hover:bg-brand-harbour-500 disabled:opacity-50"
            >
              {loading ? (
                <Loader2
                  className="h-4 w-4 motion-safe:animate-spin"
                  aria-hidden
                />
              ) : (
                <span className="text-sm font-medium">Send</span>
              )}
            </button>
          </form>
        </div>
      )}

      <button
        type="button"
        onClick={() => setOpen((v) => !v)}
        className="inline-flex min-h-[48px] items-center gap-2 rounded-full border border-brand-harbour-400/30 bg-brand-harbour-600 px-4 py-3 text-sm font-semibold text-white shadow-lg hover:bg-brand-harbour-500 focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-brand-harbour-300"
        aria-expanded={open}
        aria-controls="portal-concierge-panel"
      >
        <MessageCircle className="h-5 w-5" aria-hidden />
        Help
      </button>
    </div>
  );
}

function ConciergeMessagePane({
  messages,
  suggestions,
  followUps,
  loading,
  error,
  onSuggestion,
  onRetry,
  lastFailedUserText,
}: {
  messages: Message[];
  suggestions: string[];
  followUps: string[];
  loading: boolean;
  error: string | null;
  onSuggestion: (q: string) => void;
  onRetry: () => void;
  lastFailedUserText: string | null;
}) {
  const showStarter = messages.length === 0 && !loading;

  return (
    <div
      id="portal-concierge-panel"
      className="max-h-[min(50vh,20rem)] space-y-2 overflow-y-auto rounded-lg border border-white/10 bg-slate-900/50 p-2 text-sm"
      aria-live="polite"
      aria-busy={loading}
    >
      {showStarter && (
        <p className="text-slate-400">
          Ask anything about job links, signing in, reports, or approvals. I
          guide only — you complete actions on this page.
        </p>
      )}
      {messages.map((m, i) => (
        <div
          key={`${m.role}-${i}`}
          className={cn(
            "whitespace-pre-wrap rounded-lg px-2 py-1.5",
            m.role === "user"
              ? "bg-brand-harbour-600/25 text-white"
              : "text-slate-200",
          )}
        >
          {m.role === "assistant" ? (
            <ConciergeMessageContent text={m.content} />
          ) : (
            m.content
          )}
        </div>
      ))}
      {loading && (
        <p className="flex items-center gap-2 text-slate-400">
          <Loader2 className="h-3.5 w-3.5 motion-safe:animate-spin" />{" "}
          Thinking…
        </p>
      )}
      {error && (
        <div className="space-y-1" role="alert">
          <p className="text-destructive text-xs">{error}</p>
          {lastFailedUserText ? (
            <button
              type="button"
              onClick={onRetry}
              className="inline-flex items-center gap-1 text-xs text-brand-harbour-300 hover:underline"
            >
              <RotateCcw className="h-3 w-3" aria-hidden />
              Try again
            </button>
          ) : null}
        </div>
      )}
      {showStarter && (
        <ul className="mt-2 space-y-1">
          {suggestions.map((q) => (
            <li key={q}>
              <button
                type="button"
                className="min-h-[44px] w-full text-left text-xs text-brand-harbour-300 hover:underline"
                onClick={() => onSuggestion(q)}
              >
                {q}
              </button>
            </li>
          ))}
        </ul>
      )}
      {messages.length > 0 && !loading && !error && followUps.length > 0 && (
        <div className="border-t border-white/10 pt-2">
          <p className="mb-1 text-[10px] uppercase tracking-wide text-slate-500">
            Related
          </p>
          <ul className="space-y-1">
            {followUps.map((q) => (
              <li key={q}>
                <button
                  type="button"
                  className="text-left text-xs text-brand-harbour-300 hover:underline"
                  onClick={() => onSuggestion(q)}
                >
                  {q}
                </button>
              </li>
            ))}
          </ul>
        </div>
      )}
    </div>
  );
}