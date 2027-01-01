/**
 * Edge-safe structured error logging (no Node process APIs).
 *
 * instrumentation.ts and Edge runtimes import only from this module so
 * Turbopack never pulls process.on into the Edge instrumentation graph.
 */

export interface ErrorContext {
  route?: string;
  userId?: string | null;
  organizationId?: string | null;
  stage?: string;
  [key: string]: unknown;
}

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

type ErrorSink = (payload: Record<string, unknown>) => void;
let errorSink: ErrorSink | undefined;

/**
 * Registers the one process-wide listener for reported errors (the error
 * alert digest, lib/ops/error-alert.ts). It receives the payload after it has
 * been scrubbed. Kept as a registration so this module stays Edge-safe and
 * imports nothing server-only.
 */
export function setErrorSink(sink: ErrorSink | undefined): void {
  errorSink = sink;
}

/** Never throws — safe inside catch blocks and onRequestError. */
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
      // Logging itself is unavailable.
    }
  }
}