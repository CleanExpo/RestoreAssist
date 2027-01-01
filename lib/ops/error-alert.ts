/**
 * Error alerts: every error that reaches reportError() is counted here, and a
 * digest of what went wrong is emailed to CRON_ALERT_EMAIL (and, when set,
 * posted to ERROR_ALERT_WEBHOOK_URL) at most once per digest window.
 *
 * Why: reportError() writes one structured line to stderr, which on the
 * DigitalOcean app is the runtime log. Nobody reads that log until something
 * is already wrong, so a route that fails all afternoon alerted nobody. This
 * closes that gap with the email path the health watch already uses: no new
 * paid service. The webhook is optional and takes any endpoint that accepts a
 * JSON POST (a Slack or Teams incoming webhook, for example).
 *
 * Design choices:
 * - A digest, not one email per error. Errors are grouped by fingerprint
 *   (name, route, stage and the message with numbers and ids flattened), so a
 *   loop that fails 500 times is one line with a count of 500.
 * - State is in memory, like the health watch: the alert must still work when
 *   the database is what failed. A restart loses at most one window's counts.
 * - Recording never throws and never sends; sending happens on the timer. An
 *   error raised while a digest is being sent is not recorded, so a failing
 *   email provider cannot feed the digest that reports it.
 * - Only the already-scrubbed payload from reportError() is used, so URL
 *   tokens never reach the email or webhook. Stacks are not sent.
 */

import { readEnv } from "@/lib/env";
import { setErrorSink } from "@/lib/observability";

export const ERROR_DIGEST_EVERY_MS = 15 * 60_000;
/** Lines in one digest; the rest are summed into an "and N more" line. */
export const ERROR_DIGEST_MAX_LINES = 15;
/** Distinct fingerprints held between digests; later new ones are counted only. */
export const ERROR_DIGEST_MAX_FINGERPRINTS = 200;
export const ERROR_WEBHOOK_TIMEOUT_MS = 5_000;

export interface ErrorAlertPayload {
  message?: unknown;
  name?: unknown;
  route?: unknown;
  stage?: unknown;
  job?: unknown;
  timestamp?: unknown;
}

interface Bucket {
  name: string;
  route: string;
  stage: string;
  message: string;
  count: number;
  firstSeen: string;
  lastSeen: string;
}

const text = (v: unknown, max: number): string =>
  typeof v === "string" ? v.slice(0, max) : "";

/** Numbers, hex and long ids become "#", so one fault groups as one line. */
export function normaliseMessage(message: string): string {
  return message
    .replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi, "#")
    .replace(/\b[a-z0-9]{20,}\b/gi, "#")
    .replace(/\d+/g, "#")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 160);
}

export function fingerprintOf(p: ErrorAlertPayload): string {
  const stage = text(p.stage, 80) || text(p.job, 80);
  return [
    text(p.name, 60),
    text(p.route, 120),
    stage,
    normaliseMessage(text(p.message, 500)),
  ].join("|");
}

export interface ErrorAlertDeps {
  sendEmail: (payload: {
    to: string;
    subject: string;
    html: string;
  }) => Promise<string | null>;
  recipient: () => string | undefined;
  webhookUrl: () => string | undefined;
  post: typeof fetch;
  now: () => Date;
  log: (...args: unknown[]) => void;
}

export class ErrorAlertCollector {
  private buckets = new Map<string, Bucket>();
  private overflow = 0;
  private sending = false;

  constructor(private readonly deps: ErrorAlertDeps) {}

  /** Never throws. Called from reportError() after the log line is written. */
  record(payload: ErrorAlertPayload): void {
    try {
      if (this.sending) return;
      const key = fingerprintOf(payload);
      const at = this.deps.now().toISOString();
      const existing = this.buckets.get(key);
      if (existing) {
        existing.count += 1;
        existing.lastSeen = at;
        return;
      }
      if (this.buckets.size >= ERROR_DIGEST_MAX_FINGERPRINTS) {
        this.overflow += 1;
        return;
      }
      this.buckets.set(key, {
        name: text(payload.name, 60) || "Error",
        route: text(payload.route, 120),
        stage: text(payload.stage, 80) || text(payload.job, 80),
        message: text(payload.message, 300),
        count: 1,
        firstSeen: at,
        lastSeen: at,
      });
    } catch {
      // Counting is best-effort; the log line has already been written.
    }
  }

  pendingCount(): number {
    let n = this.overflow;
    for (const b of this.buckets.values()) n += b.count;
    return n;
  }

  /**
   * Sends one digest if anything was recorded since the last one. Returns
   * what happened. The counts are cleared before sending, so a slow or failed
   * send never doubles the next digest.
   */
  async flush(): Promise<"empty" | "sent" | "no-recipient" | "send-failed"> {
    if (this.buckets.size === 0 && this.overflow === 0) return "empty";
    const rows = [...this.buckets.values()].sort((a, b) => b.count - a.count);
    const overflow = this.overflow;
    this.buckets = new Map();
    this.overflow = 0;

    const total = rows.reduce((n, r) => n + r.count, 0) + overflow;
    const shown = rows.slice(0, ERROR_DIGEST_MAX_LINES);
    const hidden =
      rows.slice(ERROR_DIGEST_MAX_LINES).reduce((n, r) => n + r.count, 0) +
      overflow;
    const subject = `RestoreAssist: ${total} error${total === 1 ? "" : "s"} in the last ${Math.round(ERROR_DIGEST_EVERY_MS / 60_000)} minutes`;
    const lines = shown.map(
      (r) =>
        `${r.count} × ${r.name}${r.route ? ` on ${r.route}` : ""}${r.stage ? ` (${r.stage})` : ""}: ${r.message}`,
    );
    if (hidden > 0) lines.push(`and ${hidden} more`);

    const recipient = this.deps.recipient();
    const webhook = this.deps.webhookUrl();
    if (!recipient && !webhook) {
      this.deps.log(
        "[error-alert] CRON_ALERT_EMAIL and ERROR_ALERT_WEBHOOK_URL unset:",
        subject,
        "and nobody was told",
      );
      return "no-recipient";
    }

    this.sending = true;
    let ok = true;
    try {
      if (recipient) {
        try {
          const id = await this.deps.sendEmail({
            to: recipient,
            subject,
            html: `<p>${escapeHtml(subject)}. Each line is one kind of error and how often it happened.</p><ul>${lines
              .map((l) => `<li>${escapeHtml(l)}</li>`)
              .join("")}</ul><p>Full details are in the app's runtime log, searchable by the <code>[error]</code> prefix.</p>`,
          });
          if (!id) ok = false;
        } catch (error) {
          ok = false;
          this.deps.log("[error-alert] email failed:", String(error));
        }
      }
      if (webhook) {
        try {
          const res = await this.deps.post(webhook, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ text: [subject, ...lines].join("\n") }),
            signal: AbortSignal.timeout(ERROR_WEBHOOK_TIMEOUT_MS),
          });
          await res.body?.cancel().catch(() => {});
          if (!res.ok) ok = false;
        } catch (error) {
          ok = false;
          this.deps.log("[error-alert] webhook failed:", String(error));
        }
      }
    } finally {
      this.sending = false;
    }
    return ok ? "sent" : "send-failed";
  }
}

function escapeHtml(s: string): string {
  return s
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

let live: ErrorAlertCollector | undefined;
let timer: ReturnType<typeof setInterval> | undefined;

/**
 * Started once from instrumentation.ts on the Node runtime. Until it runs,
 * reportError() records nothing, so tests and scripts never send mail.
 */
export function startErrorAlerts(deps?: Partial<ErrorAlertDeps>): ErrorAlertCollector {
  if (live) return live;
  live = new ErrorAlertCollector({
    sendEmail: async (p) => {
      const { sendEmail } = await import("@/lib/email-send");
      return sendEmail(p);
    },
    recipient: () => readEnv("CRON_ALERT_EMAIL"),
    webhookUrl: () => readEnv("ERROR_ALERT_WEBHOOK_URL"),
    post: fetch,
    now: () => new Date(),
    log: (...args) => console.error(...args),
    ...deps,
  });
  const collector = live;
  setErrorSink((payload) => collector.record(payload));
  timer = setInterval(() => {
    void collector.flush().catch(() => {});
  }, ERROR_DIGEST_EVERY_MS);
  timer.unref?.();
  return collector;
}

/** Test hook. */
export function __resetErrorAlertsForTests(): void {
  if (timer) clearInterval(timer);
  timer = undefined;
  setErrorSink(undefined);
  live = undefined;
}
