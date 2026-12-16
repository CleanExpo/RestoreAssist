"use client";

import { useEffect } from "react";
import { ErrorFallback } from "@/components/ErrorFallback";
import { reportClientError } from "@/lib/observability";

export default function SignError({
  error,
  reset,
}: {
  error: Error & { digest?: string };
  reset: () => void;
}) {
  useEffect(() => {
    // Token-gated public route: report server-side only, never render details.
    reportClientError(error, { boundary: "SignError", digest: error.digest });
  }, [error]);

  return (
    <div className="flex min-h-[60vh] items-center justify-center px-4">
      <ErrorFallback
        error={error}
        reset={reset}
        title="We could not load this document"
        message="Something went wrong on our end. Try again, or use the link from your email once more. If it keeps happening, contact the business that sent it."
        hideErrorId
        showHomeLink
        homeHref="/"
        homeLabel="Go to homepage"
      />
    </div>
  );
}
