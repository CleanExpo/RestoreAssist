"use client";

/**
 * RA-1208: AI narrative card for /dashboard/analytics.
 *
 * Fetches `/api/analytics/narrative` and renders the "what changed" prose
 * above the charts. Handles loading (skeleton), empty (onboarding CTA),
 * and error (muted toast + retry) states per ticket spec. A business with no
 * AI key of its own gets a quiet note with a link instead (RA-8908).
 */
import { useState, useEffect, useCallback, useRef } from "react";
import { Sparkles, RefreshCw, AlertCircle } from "lucide-react";
import toast from "react-hot-toast";
import Link from "next/link";
import { Card, CardContent } from "@/components/ui/card";
import { Skeleton } from "@/components/ui/skeleton";
import { cn } from "@/lib/utils";
import { apiErrorMessage } from "@/lib/api-error-message";

interface NarrativeResponse {
  narrative: string;
  generatedAt: string;
  cacheHit: boolean;
  asOf?: string;
}

interface AINarrativeCardProps {
  /** The page's filters, as every other card sends them. */
  filters?: Record<string, string>;
  /** Told what the summary was read from, so the page can keep its cards together. */
  onAsOf?: (asOf: string | undefined) => void;
}

/**
 * The summary is written only on the business's own active Anthropic
 * connection, and this card loads by itself, so it asks what is connected
 * before asking for the summary. Only a clear "none" counts: when the list
 * cannot be read, the summary is requested and the route decides.
 */
async function hasNoAnthropicConnection(): Promise<boolean> {
  try {
    const res = await fetch("/api/workspace/provider-connections");
    if (!res.ok) return false;
    const body = await res.json();
    if (!Array.isArray(body?.connections)) return false;
    return !(
      body.workspaceId &&
      body.connections.some(
        (c: { provider?: string; status?: string }) =>
          c.provider === "ANTHROPIC" && c.status === "ACTIVE",
      )
    );
  } catch {
    return false;
  }
}

const NO_FILTERS: Record<string, string> = {};

export default function AINarrativeCard({
  filters = NO_FILTERS,
  onAsOf,
}: AINarrativeCardProps) {
  const [narrative, setNarrative] = useState<string | null>(null);
  const [generatedAt, setGeneratedAt] = useState<string | null>(null);
  const [cacheHit, setCacheHit] = useState(false);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [empty, setEmpty] = useState(false);
  const [needsKey, setNeedsKey] = useState(false);

  // A slower answer to an earlier choice must not replace this one's.
  const latest = useRef(0);
  const tellPage = useRef(onAsOf);
  useEffect(() => {
    tellPage.current = onAsOf;
  }, [onAsOf]);

  const fetchNarrative = useCallback(async (refresh = false) => {
    const mine = ++latest.current;
    setLoading(true);
    setError(null);
    setNeedsKey(false);
    try {
      const noConnection = await hasNoAnthropicConnection();
      if (mine !== latest.current) return;
      if (noConnection) {
        setNeedsKey(true);
        return;
      }
      const url = new URL("/api/analytics/narrative", window.location.origin);
      for (const [name, value] of Object.entries(filters)) {
        url.searchParams.set(name, value);
      }
      url.searchParams.set("compareTo", "previous");
      if (refresh) url.searchParams.set("refresh", "1");

      const res = await fetch(url);
      if (!res.ok) {
        const body = await res.json().catch(() => ({}));
        if (mine !== latest.current) return;
        // Not a fault, and nobody clicked anything: no toast.
        if (body?.code === "AI_KEY_REQUIRED") {
          setNeedsKey(true);
          return;
        }
        throw new Error(apiErrorMessage(body) || `Request failed (${res.status})`);
      }
      const data: NarrativeResponse = await res.json();
      if (mine !== latest.current) return;
      setNarrative(data.narrative);
      setGeneratedAt(data.generatedAt);
      setCacheHit(data.cacheHit);
      setEmpty(
        data.narrative.toLowerCase().includes("no reports in the selected"),
      );
      tellPage.current?.(data.asOf);
    } catch (err) {
      if (mine !== latest.current) return;
      const message =
        err instanceof Error ? err.message : "Failed to load narrative";
      setError(message);
      toast.error(message, { id: "narrative-error" });
    } finally {
      if (mine === latest.current) setLoading(false);
    }
  }, [filters]);

  useEffect(() => {
    fetchNarrative();
    // Nor one still on its way when the card is taken off the page.
    return () => {
      latest.current += 1;
    };
  }, [fetchNarrative]);

  if (loading) {
    return (
      <Card
        className={cn(
          "bg-gradient-to-br from-brand-navy/10 via-brand-bronze/10 to-brand-gold/10",
          "border-brand-gold/30 dark:border-brand-bronze/30",
        )}
      >
        <CardContent className="p-6 space-y-3">
          <div className="flex items-center gap-2 mb-2">
            <Sparkles className="w-5 h-5 text-brand-bronze dark:text-brand-gold" />
            <Skeleton className="h-5 w-48" />
          </div>
          <Skeleton className="h-4 w-full" />
          <Skeleton className="h-4 w-11/12" />
          <Skeleton className="h-4 w-3/4" />
        </CardContent>
      </Card>
    );
  }

  if (empty) {
    return (
      <Card
        className={cn(
          "bg-gradient-to-br from-brand-navy/5 via-brand-bronze/5 to-brand-gold/5",
          "border-brand-gold/20",
        )}
      >
        <CardContent className="p-6">
          <div className="flex items-start gap-3">
            <Sparkles className="w-5 h-5 text-brand-bronze dark:text-brand-gold mt-0.5" />
            <p
              className={cn(
                "text-sm",
                "text-foreground/90",
              )}
            >
              Generate your first report to see trends.
            </p>
          </div>
        </CardContent>
      </Card>
    );
  }

  if (needsKey) {
    return (
      <Card
        className={cn(
          "bg-muted/40",
          "border-neutral-200 dark:border-slate-700/60",
        )}
      >
        <CardContent className="p-6">
          <div className="flex items-start gap-3">
            <Sparkles className="w-5 h-5 text-neutral-500 mt-0.5" />
            <p className="text-sm text-foreground/90">
              Add your own AI key to see a written summary of what changed.{" "}
              <Link
                href="/dashboard/settings/ai-providers"
                className="font-medium underline"
              >
                Open AI Providers
              </Link>
            </p>
          </div>
        </CardContent>
      </Card>
    );
  }

  if (error) {
    return (
      <Card
        className={cn(
          "bg-muted/40",
          "border-neutral-200 dark:border-slate-700/60",
        )}
      >
        <CardContent className="p-6">
          <div className="flex items-start justify-between gap-4">
            <div className="flex items-start gap-3">
              <AlertCircle className="w-5 h-5 text-neutral-500 mt-0.5" />
              <div>
                <p
                  className={cn(
                    "text-sm font-medium",
                    "text-foreground/90",
                  )}
                >
                  Couldn&apos;t load the AI narrative.
                </p>
                <p
                  className={cn(
                    "text-xs mt-1",
                    "text-muted-foreground",
                  )}
                >
                  {error}
                </p>
              </div>
            </div>
            <button
              type="button"
              onClick={() => fetchNarrative()}
              aria-label="Retry loading AI narrative"
              className={cn(
                "inline-flex items-center gap-1.5 px-3 py-1.5 rounded-md text-sm font-medium",
                "border border-neutral-200 dark:border-slate-700/60",
                "bg-white dark:bg-slate-900/50",
                "hover:bg-muted transition-colors",
              )}
            >
              <RefreshCw className="w-3.5 h-3.5" />
              Retry
            </button>
          </div>
        </CardContent>
      </Card>
    );
  }

  return (
    <Card
      className={cn(
        "bg-gradient-to-br from-brand-navy/10 via-brand-bronze/10 to-brand-gold/15",
        "border-brand-gold/40 dark:border-brand-bronze/40",
        "shadow-lg",
      )}
    >
      <CardContent className="p-6">
        <div className="flex items-start gap-3">
          <div
            className={cn(
              "p-2 rounded-lg shrink-0",
              "bg-gradient-to-br from-brand-navy to-brand-bronze",
            )}
          >
            <Sparkles className="w-5 h-5 text-brand-bronze dark:text-brand-gold" />
          </div>
          <div className="flex-1 min-w-0">
            <div className="flex items-center justify-between gap-4 mb-2">
              <h3
                className={cn(
                  "text-sm font-semibold uppercase tracking-wide",
                  "text-brand-navy dark:text-brand-gold",
                )}
              >
                What changed in this period
              </h3>
              <button
                type="button"
                onClick={() => fetchNarrative(true)}
                aria-label="Refresh AI narrative"
                className={cn(
                  "p-1.5 rounded-md transition-colors",
                  "text-muted-foreground",
                  "hover:bg-muted",
                )}
              >
                <RefreshCw className="w-3.5 h-3.5" />
              </button>
            </div>
            <p
              className={cn(
                "text-base leading-relaxed",
                "text-neutral-800 dark:text-slate-200",
              )}
            >
              {narrative}
            </p>
            {generatedAt && (
              <p
                className={cn(
                  "text-xs mt-3",
                  "text-muted-foreground",
                )}
              >
                Generated {new Date(generatedAt).toLocaleString("en-AU")}
                {cacheHit ? " (cached)" : ""}
              </p>
            )}
          </div>
        </div>
      </CardContent>
    </Card>
  );
}
