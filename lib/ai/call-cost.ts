/**
 * What an AI call may cost and what it did cost: the one owner of these rules
 * for every path that holds workspace budget. One hold covers one attempt that
 * may be billed, so anything uncertain stays counted.
 */

/** Rough token count for prompt text (~4 characters a token). An average: never a hold. */
export function estimateTextTokens(...parts: (string | undefined)[]): number {
  const chars = parts.reduce((n, p) => n + (p ? p.length : 0), 0);
  return Math.ceil(chars / 4);
}

/**
 * Tokens added around the prompt text (role and turn markers, the system
 * block). A fixed allowance well above what the providers add per message.
 */
const MESSAGE_FRAMING_TOKENS = 64;

/**
 * The most tokens prompt text can count: its UTF-8 bytes plus the framing.
 * Byte-level tokenisers never emit a token for less than one byte, so this is
 * a ceiling, not an average (RA-9232: "1 " x 3,000 counted 3,200 tokens
 * against an average estimate of 1,500). Every budget hold uses this.
 */
export function maxTextTokens(...parts: (string | undefined)[]): number {
  const bytes = parts.reduce((n, p) => n + (p ? Buffer.byteLength(p, "utf8") : 0), 0);
  return bytes + MESSAGE_FRAMING_TOKENS;
}

/** Token counts that can prove what a call cost. */
export interface BilledUsage {
  inputTokens: number;
  outputTokens: number;
}

function tokenCount(value: unknown): number | null {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : null;
}

/**
 * The one check on provider usage before it prices a call (RA-9232). Accepts
 * the provider spelling (input_tokens) and the normalised one (inputTokens).
 * Returns null when the counters are missing, negative, fractional, not
 * numbers, or show no input at all (every real call reads its prompt): such
 * a call is charged at its hold, never at $0 or less.
 */
export function billedUsage(raw: unknown): BilledUsage | null {
  if (!raw || typeof raw !== "object") return null;
  const u = raw as Record<string, unknown>;
  const inputTokens = tokenCount(u.input_tokens ?? u.inputTokens);
  const outputTokens = tokenCount(u.output_tokens ?? u.outputTokens);
  if (inputTokens === null || outputTokens === null || inputTokens === 0) return null;
  return { inputTokens, outputTokens };
}

/**
 * What to hold for the text of one PDF page: the top of the published typical
 * range (1,500 to 3,000 tokens). Each page is also read as an image, which
 * estimateImageTokens() counts. An estimate, not a limit: an unusually dense
 * page can count more, and the real usage replaces it when the read finishes.
 * https://platform.claude.com/docs/en/build-with-claude/pdf-support
 */
export const PDF_PAGE_TEXT_HOLD_TOKENS = 3000;

/** Bad request, bad key, no permission, not found, too large, throttled, overloaded. */
const UNBILLED_STATUSES: readonly number[] = [400, 401, 403, 404, 413, 429, 529];

function statusOf(err: unknown): number | undefined {
  const status = (err as { status?: unknown } | null | undefined)?.status;
  return typeof status === "number" ? status : undefined;
}

/**
 * True only when the provider's HTTP status proves it refused the call before
 * doing billable work. Never decided from message text: a request id or an
 * echoed prompt can contain "429". Timeouts, dropped connections, unreadable
 * replies and other server errors may have been billed.
 */
export function refusedWithoutBilling(err: unknown): boolean {
  return UNBILLED_STATUSES.includes(statusOf(err) ?? 0);
}

/**
 * Gateway reasons that mean no call was made, or one was refused unbilled.
 * INPUT_OVER_HOLD and INPUT_UNCOUNTED are refusals made here, before the paid
 * call, when a document's input cannot be shown to fit its hold.
 */
const UNBILLED_REASONS: readonly string[] = [
  "KEY_MISSING",
  "KEY_INVALID",
  "RATE_LIMITED",
  "MODEL_OVERLOADED",
  "INPUT_OVER_HOLD",
  "INPUT_UNCOUNTED",
];

/**
 * The same rule for a failed service result, which carries the provider error
 * as its cause. A layer that drops the cause (a backup reader's success)
 * carries the decision instead as `unbilled`, computed here first.
 */
export function failedWithoutBilling(failure: { reason: string; cause?: unknown; unbilled?: boolean }): boolean {
  if (typeof failure.unbilled === "boolean") return failure.unbilled;
  return UNBILLED_REASONS.includes(failure.reason) || refusedWithoutBilling(failure.cause);
}

function retryDelayMs(err: unknown, attempt: number): number {
  const headers = (err as { headers?: { get?: (name: string) => string | null } } | null)?.headers;
  const ms = Number(headers?.get?.("retry-after-ms") ?? NaN);
  if (ms > 0) return ms;
  const seconds = Number(headers?.get?.("retry-after") ?? NaN);
  if (seconds > 0) return seconds * 1000;
  return 500 * 2 ** attempt;
}

/** Longer waits than this are handed back to the caller as the refusal. */
const MAX_RETRY_WAIT_MS = 10_000;

/**
 * Runs a paid call, retrying only a 429 or 529, which are never billed. Use it
 * with the SDK's own retries off (`maxRetries: 0`): those also repeat timeouts
 * and server errors, each of which may be charged outside the single hold.
 */
export async function retryUnbilledRefusals<T>(call: () => Promise<T>, retries = 2): Promise<T> {
  for (let attempt = 0; ; attempt++) {
    try {
      return await call();
    } catch (err) {
      const status = statusOf(err);
      if ((status !== 429 && status !== 529) || attempt >= retries) throw err;
      const delay = retryDelayMs(err, attempt);
      if (delay > MAX_RETRY_WAIT_MS) throw err;
      await new Promise((resolve) => setTimeout(resolve, delay));
    }
  }
}
