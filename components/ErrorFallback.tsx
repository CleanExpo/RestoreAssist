"use client";

import Link from "next/link";
import {
  ChromeAlertTriangle,
  ChromeHome,
  ChromeRefresh,
} from "@/components/brand/chrome-icons";

interface ErrorFallbackProps {
  error: Error & { digest?: string };
  reset: () => void;
  title?: string;
  showHomeLink?: boolean;
  homeHref?: string;
  /** Plain-English body copy. Defaults to a generic retry message. */
  message?: string;
  /** Hide the Error ID (use on token-gated public routes). */
  hideErrorId?: boolean;
  /** Label for the way-back link. Defaults to "Go Home". */
  homeLabel?: string;
}

export function ErrorFallback({
  error,
  reset,
  title = "Something went wrong",
  showHomeLink = false,
  homeHref = "/",
  message = "An unexpected error occurred. Please try again.",
  hideErrorId = false,
  homeLabel = "Go Home",
}: ErrorFallbackProps) {
  return (
    <div
      role="alert"
      className="flex flex-col items-center justify-center py-20 px-4 text-center"
    >
      <div className="w-16 h-16 bg-red-100 dark:bg-red-950/30 rounded-full flex items-center justify-center mb-6">
        <ChromeAlertTriangle className="h-8 w-8 text-destructive" />
      </div>
      <h2 className="text-2xl font-bold text-slate-900 dark:text-white mb-2">
        {title}
      </h2>
      <p className="text-slate-600 dark:text-slate-400 max-w-md mb-1">
        {message}
      </p>
      {error.digest && !hideErrorId && (
        <p className="text-xs text-slate-400 dark:text-slate-500 mb-6">
          Error ID: {error.digest}
        </p>
      )}
      <div className="flex items-center gap-3 mt-4">
        <button
          type="button"
          onClick={reset}
          className="flex items-center gap-2 px-5 py-2.5 bg-brand-harbour-500 hover:bg-brand-harbour-600 text-white rounded-lg font-medium transition-colors"
        >
          <ChromeRefresh className="h-4 w-4" />
          Try Again
        </button>
        {showHomeLink && (
          <Link
            href={homeHref}
            className="flex items-center gap-2 px-5 py-2.5 border border-slate-300 dark:border-slate-600 rounded-lg text-slate-700 dark:text-slate-300 hover:bg-slate-50 dark:hover:bg-slate-800 font-medium transition-colors"
          >
            <ChromeHome className="h-4 w-4" />
            {homeLabel}
          </Link>
        )}
      </div>
    </div>
  );
}
