"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import Link from "next/link";
import { usePathname } from "next/navigation";
import { Bot, Loader2, RotateCcw, X } from "lucide-react";
import { cn } from "@/lib/utils";
import {
  contractorContextFromPathname,
  followUpQuestionsForContractorContext,
  suggestedQuestionsForContractorContext,
} from "@/lib/concierge/contractor/grounding";
import { isContractorConciergeUiEnabled } from "@/lib/concierge/contractor/feature-flags";
import { ConciergeDashboardMessageContent } from "@/components/concierge/ConciergeDashboardMessageContent";

type Message = { role: "user" | "assistant"; content: string };

const MAX_CONVERSATION_TURNS = 24;

export function ContractorConcierge() {
  const pathname = usePathname() ?? "/dashboard";
  const pageContext = useMemo(
    () => contractorContextFromPathname(pathname),
    [pathname],
  );

  const [open, setOpen] = useState(false);
  const [messages, setMessages] = useState<Message[]>([]);
  const [input, setInput] = useState("");
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [lastFailedUserText, setLastFailedUserText] = useState<string | null>(
    null,
  );
  const inputRef = useRef<HTMLInputElement>(null);

  const suggestions = useMemo(
    () => suggestedQuestionsForContractorContext(pageContext),
    [pageContext],
  );
  const followUps = useMemo(
    () => followUpQuestionsForContractorContext(pageContext),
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
          "This conversation is long. Refresh or use /dashboard/help for articles.",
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
        const res = await fetch("/api/concierge/contractor/chat", {
          method: "POST",
          headers: { "content-type": "application/json" },
          credentials: "include",
          body: JSON.stringify({
            messages: payloadMessages,
            pageContext,
          }),
        });

        const data = (await res.json()) as {
          response?: string;
          error?: string | { message?: string };
        };

        if (!res.ok) {
          const envelope = data.error;
          const msg =
            typeof envelope === "string"
              ? envelope
              : envelope?.message ??
                (res.status === 429
                  ? "Too many questions — wait a few minutes."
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
    [loading, messages, pageContext],
  );

  const retryLast = useCallback(() => {
    if (lastFailedUserText) void send(lastFailedUserText, { retry: true });
  }, [lastFailedUserText, send]);

  if (!isContractorConciergeUiEnabled()) {
    return null;
  }

  return (
    <div className="fixed bottom-4 right-4 z-50 flex flex-col items-end gap-2 sm:bottom-6 sm:right-6">
      {open && (
        <div
          className="w-[min(100vw-2rem,26rem)] rounded-xl border border-border bg-card p-4 shadow-xl"
          role="dialog"
          aria-modal="true"
          aria-label="Pilot concierge"
        >
          <div className="mb-3 flex items-start justify-between gap-2">
            <div>
              <p className="text-sm font-semibold">Pilot concierge</p>
              <p className="text-[11px] text-muted-foreground">
                Jobs, capture, Zoho, privacy — guidance only
              </p>
            </div>
            <button
              type="button"
              onClick={() => setOpen(false)}
              className="rounded-md p-2 text-muted-foreground hover:bg-muted"
              aria-label="Close concierge"
            >
              <X className="h-4 w-4" />
            </button>
          </div>

          <ContractorConciergePane
            messages={messages}
            suggestions={suggestions}
            followUps={followUps}
            loading={loading}
            error={error}
            onSuggestion={send}
            onRetry={retryLast}
            lastFailedUserText={lastFailedUserText}
          />

          <p className="mt-2 text-[10px] text-muted-foreground">
            <Link href="/dashboard/help" className="text-primary hover:underline">
              Help articles
            </Link>
            {" · "}
            <Link
              href="/dashboard/support"
              className="text-primary hover:underline"
            >
              Support
            </Link>
          </p>

          <form
            className="mt-3 flex gap-2"
            onSubmit={(e) => {
              e.preventDefault();
              void send(input);
            }}
          >
            <label className="sr-only" htmlFor="contractor-concierge-input">
              Ask the pilot concierge
            </label>
            <input
              ref={inputRef}
              id="contractor-concierge-input"
              value={input}
              onChange={(e) => setInput(e.target.value)}
              disabled={loading}
              placeholder="Ask about capture, Zoho, portal links…"
              className="min-h-[44px] flex-1 rounded-md border border-input bg-background px-3 text-sm"
              maxLength={2000}
              autoComplete="off"
            />
            <button
              type="submit"
              disabled={loading || !input.trim()}
              className="inline-flex min-h-[44px] items-center justify-center rounded-md bg-primary px-3 text-sm font-medium text-primary-foreground disabled:opacity-50"
            >
              {loading ? (
                <Loader2 className="h-4 w-4 motion-safe:animate-spin" />
              ) : (
                "Send"
              )}
            </button>
          </form>
        </div>
      )}

      <button
        type="button"
        onClick={() => setOpen((v) => !v)}
        className={cn(
          "inline-flex min-h-[48px] items-center gap-2 rounded-full bg-primary px-4 py-3 text-sm font-semibold text-primary-foreground shadow-lg hover:bg-primary/90",
        )}
        aria-expanded={open}
      >
        <Bot className="h-5 w-5" aria-hidden />
        Concierge
      </button>
    </div>
  );
}

function ContractorConciergePane({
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
      className="max-h-[min(50vh,20rem)] space-y-2 overflow-y-auto rounded-md border border-border bg-muted/30 p-2 text-sm"
      aria-live="polite"
      aria-busy={loading}
    >
      {showStarter && (
        <p className="text-muted-foreground">
          Ask about inspections, moisture, client portal links, or Zoho. I cannot
          click buttons for you.
        </p>
      )}
      {messages.map((m, i) => (
        <div
          key={`${m.role}-${i}`}
          className={cn(
            "whitespace-pre-wrap rounded-md px-2 py-1.5",
            m.role === "user" ? "bg-primary/15" : "text-foreground",
          )}
        >
          {m.role === "assistant" ? (
            <ConciergeDashboardMessageContent text={m.content} />
          ) : (
            m.content
          )}
        </div>
      ))}
      {loading && (
        <p className="flex items-center gap-2 text-muted-foreground">
          <Loader2 className="h-3.5 w-3.5 motion-safe:animate-spin" /> Thinking…
        </p>
      )}
      {error && (
        <div className="space-y-1" role="alert">
          <p className="text-destructive text-xs">{error}</p>
          {lastFailedUserText ? (
            <button
              type="button"
              onClick={onRetry}
              className="inline-flex items-center gap-1 text-xs text-primary hover:underline"
            >
              <RotateCcw className="h-3 w-3" /> Try again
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
                className="min-h-[44px] w-full text-left text-xs text-primary hover:underline"
                onClick={() => onSuggestion(q)}
              >
                {q}
              </button>
            </li>
          ))}
        </ul>
      )}
      {messages.length > 0 && !loading && !error && followUps.length > 0 && (
        <LinkedFollowUps followUps={followUps} onSuggestion={onSuggestion} />
      )}
    </div>
  );
}

function LinkedFollowUps({
  followUps,
  onSuggestion,
}: {
  followUps: string[];
  onSuggestion: (q: string) => void;
}) {
  return (
    <div className="border-t border-border pt-2">
      <p className="mb-1 text-[10px] uppercase tracking-wide text-muted-foreground">
        Related
      </p>
      <ul className="space-y-1">
        {followUps.map((q) => (
          <li key={q}>
            <button
              type="button"
              className="text-left text-xs text-primary hover:underline"
              onClick={() => onSuggestion(q)}
            >
              {q}
            </button>
          </li>
        ))}
      </ul>
    </div>
  );
}