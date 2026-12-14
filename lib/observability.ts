/**
 * RA-1349 — structured error reporting for Vercel Observability.
 *
 * Vercel Observability auto-indexes `console.error` from Functions, but
 * the grouping + alerting works much better when we emit a consistent
 * shape: prefix + context object. This helper enforces that shape so
 * dashboards and alert rules can filter on `error.route`, `error.user`,
 * etc. without regex.
 *
 * Usage:
 *   reportError(err, { route: "/api/invoices", userId, stage: "create" });
 */

export interface ErrorContext {
  route?: string;
  userId?: string | null;
  organizationId?: string | null;
  stage?: string;
  [key: string]: unknown;
}

// Routes whose URL secret IS the credential (CLAUDE.md, token-gated routes).
// A logged path must never carry it. Query strings are dropped for the same
// reason: they can hold tokens and personal details.
const TOKEN_ROUTE =
  /^(\/(?:portal|sign|capture|invite|invoices\/public))\/[^/]+/;

export function redactRoutePath(path: string): string {
  const bare = path.split("?")[0].split("#")[0];
  return bare.replace(TOKEN_ROUTE, "$1/[token]");
}

export function reportError(error: unknown, context: ErrorContext = {}): void {
  const payload = {
    message: error instanceof Error ? error.message : String(error),
    name: error instanceof Error ? error.name : "UnknownError",
    stack: error instanceof Error ? error.stack : undefined,
    timestamp: new Date().toISOString(),
    ...context,
  };
  // Prefix lets Vercel Observability filter on `[error]` and alert
  // policies group by payload.route / payload.stage.
  console.error("[error]", JSON.stringify(payload));
}

/**
 * Client-side helper — POSTs to /api/observability/client-error so
 * the exception ends up in Vercel Function logs (server-side, queryable)
 * rather than only in browser console (non-queryable).
 */
export async function reportClientError(
  error: unknown,
  context: ErrorContext = {},
): Promise<void> {
  try {
    await fetch("/api/observability/client-error", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        message: error instanceof Error ? error.message : String(error),
        name: error instanceof Error ? error.name : "UnknownError",
        stack: error instanceof Error ? error.stack : undefined,
        url: typeof window !== "undefined" ? window.location.href : undefined,
        userAgent:
          typeof navigator !== "undefined" ? navigator.userAgent : undefined,
        ...context,
      }),
      keepalive: true, // Survives page unload
    });
  } catch {
    // Don't throw from error reporting — if the endpoint is down, console
    // still has the stack. RA-1109: no swallowing — the original error
    // is NOT caught here; caller handles it. We only swallow the REPORT
    // error.
  }
}

interface ProcessLike {
  on(event: string, listener: (...args: unknown[]) => void): unknown;
  listenerCount(event: string): number;
}

/**
 * Process-level boundary: a rejected promise nobody awaited, or an exception
 * that is about to end the process, becomes one structured [error] line
 * instead of reaching only the raw console. It observes only: it does not
 * change whether the process exits. Installs once per process.
 */
export function installProcessErrorHandlers(
  proc: ProcessLike = process as unknown as ProcessLike,
): void {
  if (proc.listenerCount("unhandledRejection") > 0) return;
  proc.on("unhandledRejection", (reason) => {
    reportError(reason, { stage: "unhandledRejection" });
  });
  proc.on("uncaughtExceptionMonitor", (error, origin) => {
    reportError(error, { stage: String(origin ?? "uncaughtException") });
  });
}
