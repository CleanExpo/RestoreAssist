"use client";

import { useEffect } from "react";
import { ErrorFallback } from "@/components/ErrorFallback";
import { reportClientError } from "@/lib/observability";

export default function CaptureError({
  error,
  reset,
}: {
  error: Error & { digest?: string };
  reset: () => void;
}) {
  useEffect(() => {
    // Token-gated public route: report server-side only, never render details.
    reportClientError(error, { boundary: "CaptureError", digest: error.digest });
  }, [error]);

  return (
    <div className="flex min-h-[60vh] items-center justify-center px-4">
      <ErrorFallback
        error={error}
        reset={reset}
        title="We could not load this page"
        message="Something went wrong on our end. Try again, or open the link from your message once more. Photos you have already uploaded are safe."
        hideErrorId
        showHomeLink
        homeHref="/"
        homeLabel="Go to homepage"
      />
    </div>
  );
}
