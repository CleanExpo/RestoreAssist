"use client";

import { useEffect } from "react";
import { ErrorFallback } from "@/components/ErrorFallback";
import { reportClientError } from "@/lib/observability";

export default function CaptureError({
  error,
  retry,
}: {
  error: Error & { digest?: string };
  retry: () => void;
}) {
  useEffect(() => {
    // Token-gated public route: report server-side only, never render details.
    reportClientError(error, { boundary: "CaptureError", digest: error.digest });
  }, [error]);

  return (
    <div className="flex min-h-[60vh] items-center justify-center px-4">
      <ErrorFallback
        error={error}
        reset={retry}
        title="This page could not load"
        message="Try again or reopen your link from the message."
        hideErrorId
        showHomeLink
        homeHref="/"
        homeLabel="Go to homepage"
      />
    </div>
  );
}
