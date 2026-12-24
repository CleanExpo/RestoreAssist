import { sendTransactionalEmail } from "@/lib/email/send-transactional";
import { deliverEmailOnce } from "@/lib/email-delivery-ledger";
import {
  EmailDeliveryNotAttempted,
  EmailDeliveryRejected,
  WITHDRAWN,
} from "@/lib/email-delivery-errors";
import type { TrialEmail } from "./emails";

/**
 * Founding Trial mail through the shared once-only ledger. The ledger's `kind`
 * carries the enrolment, so one indexed read finds a business's whole history.
 */
export const mailKind = (enrolmentId: string) => `founding-trial:${enrolmentId}`;
export const mailKey = (enrolmentId: string, key: string) => `ft:${enrolmentId}:${key}`;

/**
 * The ledger never repeats a send whose outcome is unknown (a timeout, say).
 * A trial notice that never arrived costs the business more than one that
 * arrives twice, so an unknown outcome earns exactly one second attempt.
 */
const SECOND = "#2";

export interface LedgerRow {
  idempotencyKey: string;
  kind: string;
  status: string;
  updatedAt: Date;
  leaseExpiresAt: Date | null;
  lastError: string | null;
}

/** Being sent right now by another run. Not an unknown outcome, so not ours to repeat. */
const inFlight = (row: LedgerRow) =>
  row.status === "PENDING" && !!row.leaseExpiresAt && row.leaseExpiresAt.getTime() > Date.now();

export interface MailHistory {
  /** Sent, or tried twice with an unknown outcome. */
  mailed: Map<string, Date>;
  /** Of those, the ones we cannot say arrived. */
  uncertain: Set<string>;
  /** Of those, the ones whose second try is leaving right now: too soon to doubt. */
  sending: Set<string>;
  /** The latest message was refused outright, so it is still owed. */
  lastRefused: boolean;
  /** Messages whose latest try was refused. */
  refused: Set<string>;
  /** First attempt had an unknown outcome and the second is still owed. */
  retry: Set<string>;
  /** The latest message that arrived, or may have. */
  lastMailAt: Date | null;
}

export function mailHistory(enrolmentId: string, rows: LedgerRow[]): MailHistory {
  const prefix = mailKey(enrolmentId, "");
  const history: MailHistory = {
    mailed: new Map(),
    uncertain: new Set(),
    sending: new Set(),
    lastRefused: false,
    refused: new Set(),
    lastMailAt: null,
    retry: new Set(),
  };
  let latestAt = 0;
  const byKey = new Map<string, { first?: LedgerRow; second?: LedgerRow }>();
  for (const row of rows) {
    if (!row.idempotencyKey.startsWith(prefix)) continue;
    // Held back by us, not refused by them.
    if (row.status === "FAILED" && row.lastError?.startsWith(WITHDRAWN)) continue;
    if (row.updatedAt.getTime() >= latestAt) {
      latestAt = row.updatedAt.getTime();
      history.lastRefused = row.status === "FAILED";
    }
    if (row.status !== "FAILED" && row.updatedAt.getTime() > (history.lastMailAt?.getTime() ?? 0)) {
      history.lastMailAt = row.updatedAt;
    }
    const raw = row.idempotencyKey.slice(prefix.length);
    const isSecond = raw.endsWith(SECOND);
    const key = isSecond ? raw.slice(0, -SECOND.length) : raw;
    const pair = byKey.get(key) ?? {};
    pair[isSecond ? "second" : "first"] = row;
    byKey.set(key, pair);
  }
  for (const [key, { first, second }] of byKey) {
    const latest = second ?? first!;
    if (latest.status === "SENT") history.mailed.set(key, latest.updatedAt);
    else if (latest.status === "FAILED") {
      history.refused.add(key);
      if (second) history.retry.add(key);
    } else if (second) {
      history.mailed.set(key, latest.updatedAt);
      history.uncertain.add(key);
      if (inFlight(latest)) history.sending.add(key);
    } else if (!inFlight(latest)) history.retry.add(key);
  }
  return history;
}

export interface OutgoingMail extends Omit<TrialEmail, "headers"> {
  to: string;
  headers?: Record<string, string>;
  organizationId?: string;
}

/** Hands one message to the provider. Replaced in tests and the simulation. */
export type SendMail = (mail: OutgoingMail) => Promise<{ data: { id: string } | null }>;

export const sendThroughProvider: SendMail = async (mail) => {
  const result = await sendTransactionalEmail(mail);
  if (result.data?.id) return result;
  const name = result.error?.name ?? "missing_receipt";
  const message = `Founding Trial email not sent: ${name} ${result.error?.message ?? ""}`.trim();
  if (name === "not_configured") throw new EmailDeliveryNotAttempted(message);
  if (result.error && name !== "send_failed" && !name.endsWith("missing_receipt")) {
    throw new EmailDeliveryRejected(message);
  }
  throw new Error(message);
};

export async function deliverTrialMail(input: {
  enrolmentId: string;
  key: string;
  secondAttempt: boolean;
  mail: OutgoingMail;
  send: SendMail;
}): Promise<void> {
  const idempotencyKey =
    mailKey(input.enrolmentId, input.key) + (input.secondAttempt ? SECOND : "");
  await deliverEmailOnce({
    idempotencyKey,
    kind: mailKind(input.enrolmentId),
    recipient: input.mail.to,
    payloadIdentity: idempotencyKey,
    // The notice belongs to the business, so a corrected address may receive it.
    recipientMayChange: true,
    send: () => input.send(input.mail),
  });
}
