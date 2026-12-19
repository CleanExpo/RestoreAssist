"use client";

/**
 * Root layout error boundary. Must stay minimal: own <html>/<body>, inline
 * styles only, no shared design-system or lib imports. External imports pull
 * this file into a wider Turbopack graph and break when a service worker or
 * stale HMR cache serves outdated chunks (module factory unavailable).
 */

import { useEffect } from "react";

export default function GlobalError({
  error,
  retry,
}: {
  error: Error & { digest?: string };
  retry: () => void;
}) {
  useEffect(() => {
    console.error("[GlobalError]", error);
    // Inline report — avoid importing @/lib/observability here.
    try {
      void fetch("/api/observability/client-error", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        // Allow-list, not scrub: this file may not import the scrubber
        // (lib/observability.ts), and a message or stack can carry a URL
        // secret in any shape. The digest ties this report to the server log
        // line for the same error. The path is withheld for the same reason.
        body: JSON.stringify({
          message: "Root layout error (message withheld; see digest)",
          name: error.name,
          url:
            typeof window !== "undefined"
              ? window.location.origin + "/[path-withheld]"
              : undefined,
          userAgent:
            typeof navigator !== "undefined" ? navigator.userAgent : undefined,
          boundary: "GlobalError",
          digest: error.digest,
        }),
        keepalive: true,
      });
    } catch {
      // Reporting must never throw from an error boundary.
    }
  }, [error]);

  return (
    <html lang="en">
      <body
        style={{
          margin: 0,
          fontFamily:
            '-apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif',
        }}
      >
        <div
          style={{
            minHeight: "100vh",
            display: "flex",
            alignItems: "center",
            justifyContent: "center",
            background: "#0f172a",
            padding: "20px",
          }}
        >
          <div style={{ textAlign: "center", maxWidth: "400px" }}>
            <div
              style={{
                width: "64px",
                height: "64px",
                borderRadius: "50%",
                background: "rgba(239,68,68,0.15)",
                display: "flex",
                alignItems: "center",
                justifyContent: "center",
                margin: "0 auto 24px",
                fontSize: "32px",
              }}
            >
              !
            </div>
            <h2
              style={{
                color: "#fff",
                fontSize: "24px",
                fontWeight: 700,
                margin: "0 0 8px",
              }}
            >
              Something went wrong
            </h2>
            <p
              style={{ color: "#94a3b8", fontSize: "14px", margin: "0 0 24px" }}
            >
              A critical error occurred. Please try refreshing the page.
            </p>
            {error.digest && (
              <p
                style={{
                  color: "#475569",
                  fontSize: "12px",
                  margin: "0 0 16px",
                }}
              >
                Error ID: {error.digest}
              </p>
            )}
            <button
              onClick={retry}
              style={{
                padding: "10px 24px",
                background: "#06b6d4",
                color: "#fff",
                border: "none",
                borderRadius: "8px",
                fontWeight: 600,
                fontSize: "14px",
                cursor: "pointer",
              }}
            >
              Try Again
            </button>
          </div>
        </div>
      </body>
    </html>
  );
}
