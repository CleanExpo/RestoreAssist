/**
 * RA-1548 — unified API error envelope.
 *
 * Replaces the ad-hoc `NextResponse.json({ error: "..." }, { status: 500 })`
 * pattern with a single helper that:
 *
 *   1. Emits a consistent envelope: `{ error: { code, message, eventId? } }`
 *      so clients can switch on `code` without parsing English strings.
 *   2. Calls `reportError` with route + stage + context in one place — no
 *      more routes silently dropping the error on the floor (RA-1547).
 *   3. Maps well-known Prisma error codes (P2002 unique, P2025 not-found,
 *      P2003 FK) to the correct HTTP status (RA-1554), so "record not
 *      found" doesn't collapse into a 500.
 *
 * Callers:
 *
 *   return apiError(request, { code: "VALIDATION", message: "...", status: 400 });
 *   return apiError(request, { code: "NOT_FOUND", message: "...", status: 404 });
 *   return apiError(request, { code: "INTERNAL", message: "...", err, stage: "update" });
 *
 * For unexpected exceptions wrap in `try/catch` and use `fromException`
 * which does the Prisma mapping automatically.
 */

import { NextRequest, NextResponse } from "next/server";
import { reportError, type ErrorContext } from "@/lib/observability";

/**
 * Machine-readable error codes. The 402s, by the customer action each means
 * (RA-8001):
 *
 *   PAYMENT_REQUIRED          on agent workflow create/execute and on
 *                             field-assist: add your own Anthropic key in
 *                             Settings. On routes that pre-date RA-8001 it
 *                             still means an active plan is required
 *                             (e.g. app/api/analytics/narrative), so the code
 *                             is overloaded: clients render `error.message`.
 *   AI_SUBSCRIPTION_INACTIVE  renew the plan.
 *   (legacy `{ error, upgradeRequired }` bodies from
 *   requireActiveSubscription, outside this envelope)  upgrade.
 *
 * GOVERNOR_UNAVAILABLE is a 503: the gate or key check could not be read, or
 * a funded trial's platform key is missing (an ops fault). Retry later.
 *
 * CLAIMS_ANALYSIS_PAUSED is a 503: staff have paused claims analysis for a
 * maintenance window (CLAIMS_ANALYSIS_PAUSED=1, RA-8043e). Retry later.
 */
export type ApiErrorCode =
  | "VALIDATION"
  | "UNAUTHORIZED"
  | "FORBIDDEN"
  | "NOT_FOUND"
  | "GONE"
  | "PRECONDITION_FAILED"
  | "PAYLOAD_TOO_LARGE"
  | "CONFLICT"
  // RA-8388: a 409 that reloading will not clear. The save would change or
  // remove a reading a signature vouches for; `fields` names the row.
  | "SIGNED_ROW_REFUSED"
  // RA-8495: office intake refusals the UI must tell apart from other 409s.
  | "NO_ORGANISATION"
  | "JOB_NUMBER_COLLISION"
  // RA-8011: a 428 for a write that must carry a precondition header
  // (`If-Match` on a lead edit, `Idempotency-Key` on a lead create).
  | "PRECONDITION_REQUIRED"
  // RA-8011: a 409 for a WON lead whose job is already linked to another lead.
  | "INSPECTION_ALREADY_WON"
  // RA-8011: a 403 for a lead the caller can see but may not change (a
  // MANAGER on a colleague's client).
  | "LEAD_READ_ONLY"
  // RA-8011: a 409 for moving a WON lead to another stage. Final in slice B.
  | "LEAD_WON_FINAL"
  // RA-7968: a 423 for a change to a job that has ended. The code and status
  // are shared with the capture screens in lib/inspections/finished-job.ts.
  | "JOB_FINISHED"
  | "PAYMENT_REQUIRED"
  | "AI_SUBSCRIPTION_INACTIVE"
  | "GOVERNOR_UNAVAILABLE"
  | "CLAIMS_ANALYSIS_PAUSED"
  | "FEATURE_UNAVAILABLE"
  // RA-8899: a 422 from a water-frame writer asked to write a claim type it
  // cannot write yet (Trauma / Biohazard). The job itself is saved.
  | "CLAIM_TYPE_WRITER_UNAVAILABLE"
  | "RATE_LIMITED"
  | "UPSTREAM_FAILED"
  | "INTERNAL";

export interface ApiErrorInput {
  code: ApiErrorCode;
  message: string;
  status: number;
  /** Raw exception (optional) — logged via reportError for Observability. */
  err?: unknown;
  /** Logical stage in the handler (e.g. "load", "update", "sync"). */
  stage?: string;
  /** Extra structured context for the log line. */
  context?: Record<string, unknown>;
  /** Optional per-field validation details echoed to the client (422). */
  fields?: Record<string, string>;
}

function newEventId(): string {
  // Short correlation id: good enough to pair a log line with a user
  // complaint ("Error ID abc123"). Not cryptographically random — this
  // is an observability tag, not a secret.
  return Math.random().toString(36).slice(2, 10);
}

/**
 * RA-8962: a bearer token in the URL path (an invitation or portal link) must
 * never reach a log line or an error report. This is the one owner: both
 * `logRefusal` and `reportError` take their route from here, so a route that
 * calls `apiError` is covered without remembering to redact.
 *
 * Allow-list, not deny-list. A first version recognised token shapes and was
 * walked around by an escaped token (`%61bc...`). Now a segment is kept only
 * when it is a plain route word (lower-case letters joined by hyphens, up to
 * 40 characters, as the static segments under app/api are) or a short
 * identifier (letters, digits, `_` and `-`, up to 24 characters, such as a
 * record id in a test or a version marker). Every other segment, whatever its
 * encoding or shape (48-character invite tokens, 25-character cuids, escaped
 * or upper-case forms), is logged as `:param`. Logs still group by endpoint.
 */
const ROUTE_WORD = /^[a-z]+(?:-[a-z]+)*$/;
const SHORT_IDENTIFIER = /^[A-Za-z0-9_-]{1,24}$/;
const MAX_ROUTE_WORD_LENGTH = 40;

export function redactPathParams(pathname: string): string {
  return pathname
    .split("/")
    .map((segment) =>
      segment === "" ||
      SHORT_IDENTIFIER.test(segment) ||
      (segment.length <= MAX_ROUTE_WORD_LENGTH && ROUTE_WORD.test(segment))
        ? segment
        : ":param",
    )
    .join("/");
}

function routeFromRequest(req?: NextRequest): string | undefined {
  if (!req) return undefined;
  try {
    return redactPathParams(new URL(req.url).pathname);
  } catch {
    return undefined;
  }
}

/**
 * RA-8388: the one owner of the "a request was refused" log line.
 *
 * A 4xx is not an error, so it stays out of `reportError` and the error feed.
 * It still has to be visible: three review rounds each found a refusal that
 * left nothing behind, because the line existed only where a route author
 * remembered to write one. `apiError` calls this for every 4xx it answers.
 * A route that answers a refusal in its own body shape calls it directly.
 *
 * Logs the code, status, route path, stage and event id. Never the message,
 * the query string, the context or any submitted value.
 */
export function logRefusal(
  request: NextRequest | string | undefined,
  refusal: { code: string; status: number; stage?: string; eventId?: string },
): string {
  const eventId = refusal.eventId ?? newEventId();
  console.warn(
    "[api-refusal]",
    JSON.stringify({
      code: refusal.code,
      status: refusal.status,
      route:
        typeof request === "string"
          ? redactPathParams(request)
          : routeFromRequest(request),
      stage: refusal.stage,
      eventId,
    }),
  );
  return eventId;
}

export function apiError(
  request: NextRequest | undefined,
  input: ApiErrorInput,
): NextResponse {
  const eventId = newEventId();
  const route = routeFromRequest(request);

  // Only call reportError for 5xx and unexpected UPSTREAM_FAILED — 4xx
  // are expected client errors and would drown the observability feed.
  const shouldReport = input.status >= 500 || input.code === "UPSTREAM_FAILED";

  if (!shouldReport && !input.err && input.status >= 400) {
    logRefusal(request, {
      code: input.code,
      status: input.status,
      stage: input.stage,
      eventId,
    });
  }

  if (shouldReport || input.err) {
    reportError(input.err ?? new Error(input.message), {
      route,
      stage: input.stage,
      code: input.code,
      status: input.status,
      eventId,
      ...(input.context ?? {}),
    } satisfies ErrorContext);
  }

  return NextResponse.json(
    {
      error: {
        code: input.code,
        message: input.message,
        eventId,
        ...(input.fields ? { fields: input.fields } : {}),
      },
    },
    { status: input.status },
  );
}

/**
 * Convert an exception thrown from a handler into a standardised error
 * response. Handles the common Prisma known-request-error cases.
 */
export function fromException(
  request: NextRequest | undefined,
  err: unknown,
  opts: { stage?: string; context?: Record<string, unknown> } = {},
): NextResponse {
  // Prisma surfaces known errors with a `code` string (e.g. "P2025").
  // We don't import @prisma/client/runtime/library at the top level to
  // keep this helper usable in edge runtimes; instead duck-type.
  const prismaCode =
    typeof err === "object" &&
    err !== null &&
    "code" in err &&
    typeof (err as { code: unknown }).code === "string"
      ? (err as { code: string }).code
      : undefined;

  // A tenant who has not set their organisation locale yet is a 4xx, not a
  // server fault. Matched by code rather than by importing the class: that
  // module is `server-only` and this helper must stay edge-usable, which is
  // the same reason the Prisma cases below are duck-typed.
  if (prismaCode === "ORGANIZATION_LOCALE_REQUIRED") {
    return apiError(request, {
      code: "VALIDATION",
      message:
        "Set your organisation locale (country) before creating financial records",
      status: 422,
      err,
      stage: opts.stage,
      context: opts.context,
    });
  }

  if (prismaCode === "P2025") {
    return apiError(request, {
      code: "NOT_FOUND",
      message: "Record not found",
      status: 404,
      err,
      stage: opts.stage,
      context: opts.context,
    });
  }

  if (prismaCode === "P2002") {
    return apiError(request, {
      code: "CONFLICT",
      message: "A record with these unique fields already exists",
      status: 409,
      err,
      stage: opts.stage,
      context: opts.context,
    });
  }

  if (prismaCode === "P2003") {
    return apiError(request, {
      code: "CONFLICT",
      message: "Foreign key constraint failed — related record missing",
      status: 409,
      err,
      stage: opts.stage,
      context: opts.context,
    });
  }

  // Postgres down / refused — do not report as a vague 500.
  if (
    prismaCode === "ECONNREFUSED" ||
    prismaCode === "P1001" ||
    prismaCode === "P1017" ||
    (typeof err === "object" &&
      err !== null &&
      "message" in err &&
      /ECONNREFUSED|Can't reach database server/i.test(
        String((err as { message: unknown }).message),
      ))
  ) {
    return apiError(request, {
      code: "UPSTREAM_FAILED",
      message:
        "Database is unreachable. Check DATABASE_URL and that Postgres is running.",
      status: 503,
      err,
      stage: opts.stage,
      context: { ...opts.context, reason: "database_unavailable" },
    });
  }

  return apiError(request, {
    code: "INTERNAL",
    message: "Internal server error",
    status: 500,
    err,
    stage: opts.stage,
    context: opts.context,
  });
}
