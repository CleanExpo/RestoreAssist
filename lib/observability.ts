/**
 * RA-1349 — structured error reporting. Production runs on DigitalOcean, whose
 * runtime log holds these lines; lib/ops/error-alert.ts emails a digest of them.
 *
 * Server logging primitives live in observability-report.ts (Edge-safe).
 * Process handlers live in observability-process.ts (Node-only).
 */

export type { ErrorContext } from "@/lib/observability-report";
export {
  scrubTokens,
  redactRoutePath,
  reportError,
  setErrorSink,
} from "@/lib/observability-report";

import {
  redactRoutePath,
  scrubTokens,
  type ErrorContext,
} from "@/lib/observability-report";

const scrubValue = (value: unknown): unknown =>
  typeof value === "string" ? scrubTokens(value) : value;

/**
 * The body sent to /api/observability/client-error. The server logs these
 * fields as sent, so every string is scrubbed here, before it leaves the
 * browser: message, stack, context values, and a path-only URL.
 */
export function buildClientErrorPayload(
  error: unknown,
  context: ErrorContext = {},
  location?: { origin: string; pathname: string },
  userAgent?: string,
): Record<string, unknown> {
  return {
    message: scrubTokens(
      error instanceof Error ? error.message : String(error),
    ),
    name: error instanceof Error ? error.name : "UnknownError",
    stack:
      error instanceof Error && error.stack
        ? scrubTokens(error.stack)
        : undefined,
    url: location
      ? `${location.origin}${redactRoutePath(location.pathname)}`
      : undefined,
    userAgent,
    ...Object.fromEntries(
      Object.entries(context).map(([k, v]) => [k, scrubValue(v)]),
    ),
  };
}

export async function reportClientError(
  error: unknown,
  context: ErrorContext = {},
): Promise<void> {
  try {
    await fetch("/api/observability/client-error", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(
        buildClientErrorPayload(
          error,
          context,
          typeof window !== "undefined" ? window.location : undefined,
          typeof navigator !== "undefined" ? navigator.userAgent : undefined,
        ),
      ),
      keepalive: true,
    });
  } catch {
    // Don't throw from error reporting.
  }
}