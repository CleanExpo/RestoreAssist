/**
 * RA-1349 — structured error reporting. Production runs on DigitalOcean, whose
 * runtime log holds these lines; lib/ops/error-alert.ts emails a digest of them.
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

// Routes whose URL secret IS the credential (CLAUDE.md, token-gated routes;
// the list is every `[token]` folder under app/, page and API). Two rules, one
// owner (scrubTokens), applied to every logged string:
//  1. the segment after a token route's prefix is replaced;
//  2. so is any segment of 32 or more opaque characters, which catches a new
//     token route nobody added to the list. A record id (cuid, 25) stays readable.
const TOKEN_ROUTE =
  /(\/(?:api\/)?(?:portal\/insurer|portal|sign|capture|invites?|invoices\/public|authority-forms\/sign))\/[^/\s"'?#\\]+/g;
const LONG_SEGMENT = /\/[A-Za-z0-9_-]{32,}(?=[/\s"'?#\\]|$)/g;
const SECRET_QUERY = /([?&](?:token|key|secret|code|sig|signature)=)[^&\s"'#\\]+/gi;

/** Remove URL secrets from any text that is about to be logged. */
export function scrubTokens(text: string): string {
  return text
    .replace(TOKEN_ROUTE, "$1/[token]")
    .replace(LONG_SEGMENT, "/[token]")
    .replace(SECRET_QUERY, "$1[redacted]");
}

/** A path for logging: no query string, no fragment, no URL secret. */
export function redactRoutePath(path: string): string {
  return scrubTokens(path.split("?")[0].split("#")[0]);
}

const scrubValue = (value: unknown): unknown =>
  typeof value === "string" ? scrubTokens(value) : value;

/**
 * Never throws. It runs inside catch blocks (the cron runner records the
 * failed run after calling it), so an error here must not replace the
 * caller's own failure handling. An error value whose message, stack or
 * toString is not a plain string falls back to a fixed line with no raw
 * content, so nothing unscrubbed reaches the log.
 */
type ErrorSink = (payload: Record<string, unknown>) => void;
let errorSink: ErrorSink | undefined;

/**
 * Registers the one process-wide listener for reported errors (the error
 * alert digest, lib/ops/error-alert.ts). It receives the payload after it has
 * been scrubbed. Kept as a registration so this module, which the browser
 * also loads, imports nothing server-only.
 */
export function setErrorSink(sink: ErrorSink | undefined): void {
  errorSink = sink;
}

export function reportError(error: unknown, context: ErrorContext = {}): void {
  try {
    const scrubbedContext = Object.fromEntries(
      Object.entries(context).map(([k, v]) => [k, scrubValue(v)]),
    );
    const payload = {
      message: scrubTokens(
        String(error instanceof Error ? error.message : error),
      ),
      name: error instanceof Error ? String(error.name) : "UnknownError",
      stack:
        error instanceof Error && error.stack
          ? scrubTokens(String(error.stack))
          : undefined,
      timestamp: new Date().toISOString(),
      ...scrubbedContext,
    };
    // One searchable line per error in the runtime log (DigitalOcean in
    // production), grouped by payload.route / payload.stage.
    console.error("[error]", JSON.stringify(payload));
    try {
      errorSink?.(payload);
    } catch {
      // The alert digest is best-effort; the log line is already written.
    }
  } catch {
    try {
      console.error(
        "[error]",
        JSON.stringify({
          message: "error report could not be built",
          stage:
            typeof context.stage === "string"
              ? scrubTokens(context.stage)
              : undefined,
          timestamp: new Date().toISOString(),
        }),
      );
    } catch {
      // Logging itself is unavailable; there is nothing further to do.
    }
  }
}

/**
 * Client-side helper — POSTs to /api/observability/client-error so
 * the exception ends up in Vercel Function logs (server-side, queryable)
 * rather than only in browser console (non-queryable).
 */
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
}

const installedOn = new WeakSet<object>();

/**
 * The live process, reached only through `process.on`. One stable object, so
 * the install-once check holds across calls. Handing `process` itself over as
 * a value would let env reads hide from the .env.example coverage scan
 * (RA-7477), which fails closed on that shape.
 */
const liveProcess: ProcessLike = {
  on: (event, listener) =>
    process.on(event as "unhandledRejection", listener as () => void),
};

/**
 * Process-level boundary: a rejected promise nobody awaited, or an exception
 * that is about to end the process, becomes one structured [error] line
 * instead of reaching only the raw console. It observes only: it does not
 * change whether the process exits. Installs once per process.
 */
export function installProcessErrorHandlers(
  proc: ProcessLike = liveProcess,
): void {
  // Ours, not "any": Next installs its own unhandledRejection listener, and
  // counting that one would leave this boundary silently off.
  if (installedOn.has(proc)) return;
  installedOn.add(proc);
  proc.on("unhandledRejection", (reason) => {
    reportError(reason, { stage: "unhandledRejection" });
  });
  proc.on("uncaughtExceptionMonitor", (error, origin) => {
    reportError(error, { stage: String(origin ?? "uncaughtException") });
  });
}
