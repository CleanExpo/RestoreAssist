import { apiErrorMessage } from "@/lib/api-error-message";
import { oneTabAtATime } from "@/lib/one-tab-at-a-time";

/**
 * A new invoice sent and not yet clearly answered. It is kept in the browser
 * for the person who sent it, so a reload, another tab or going back to the
 * same details sends the same request under the same key, and one invoice is
 * made. Only a fingerprint of the details is kept, never the customer's.
 */
interface UnansweredInvoice {
  key: string;
  details: string;
  at: number;
  /** The person was told it may have been made, and went on to change it. */
  warned?: boolean;
}

export const CHECK_LAST_INVOICE =
  "Your last try may already have made an invoice. Look in your invoices for it, then try again if it is not there.";

const NOT_ANSWERED =
  "We could not confirm the invoice was made. Try again: the same details will not make a second one.";

export type PostedInvoice =
  /** `already`: an earlier try had made it. */
  | { kind: "made"; id: string; already: boolean }
  /** Nothing was sent, or the answer does not settle it. */
  | { kind: "check-last" | "unanswered" | "refused"; message: string };

/** The server keeps an answer for a day. After that the key protects nothing. */
const KEPT_MS = 23 * 60 * 60 * 1000;

const prefix = (userId: string) => `new-invoice:${userId}:`;

// Where they go when the browser will not keep them, until the page is closed.
const inMemory = new Map<string, string>();

function save(userId: string, sent: UnansweredInvoice) {
  const name = prefix(userId) + sent.key;
  try {
    localStorage.setItem(name, JSON.stringify(sent));
  } catch {
    inMemory.set(name, JSON.stringify(sent));
  }
}

function forget(userId: string, key: string) {
  inMemory.delete(prefix(userId) + key);
  try {
    localStorage.removeItem(prefix(userId) + key);
  } catch {
    // It stays, and the same details go out under the same key.
  }
}

function readUnanswered(userId: string): UnansweredInvoice[] {
  const entries = new Map(inMemory);
  try {
    for (const name of Object.keys(localStorage)) {
      entries.set(name, localStorage.getItem(name) ?? "");
    }
  } catch {
    // Only what this page remembers.
  }
  return [...entries].flatMap(([name, value]) => {
    if (!name.startsWith(prefix(userId))) return [];
    try {
      const sent = JSON.parse(value);
      return typeof sent?.key === "string" &&
        typeof sent.details === "string" &&
        typeof sent.at === "number"
        ? [sent as UnansweredInvoice]
        : [];
    } catch {
      return [];
    }
  });
}

async function fingerprint(body: string): Promise<string> {
  const bytes = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(body));
  return [...new Uint8Array(bytes)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

/** The key to send these details under, or null when the person should look first. */
function chooseKey(userId: string, details: string): Promise<string | null> {
  return oneTabAtATime(prefix(userId), () => {
    const unanswered = readUnanswered(userId);
    const isOld = (sent: UnansweredInvoice) => Date.now() - sent.at > KEPT_MS;
    const same = unanswered.find((sent) => sent.details === details);
    if (same && !isOld(same)) return same.key;
    const unseen = unanswered.filter((sent) => !sent.warned);
    // Too old to be sent again safely, and once warned of, of no more use.
    for (const sent of unanswered.filter(isOld)) forget(userId, sent.key);
    if (unseen.length > 0 || same) {
      for (const sent of unseen) {
        if (!isOld(sent)) save(userId, { ...sent, warned: true });
      }
      return null;
    }
    const key = `new-invoice:${crypto.randomUUID()}`;
    save(userId, { key, details, at: Date.now() });
    return key;
  });
}

/**
 * Makes a new invoice so that pressing the button again after a lost answer
 * gives back the first one. The try is kept until the answer names the invoice
 * or clearly refuses it. When the details changed after such a try, nothing is
 * sent the first time, so the person can look for the invoice.
 */
export async function postInvoiceOnce(
  userId: string,
  payload: object,
): Promise<PostedInvoice> {
  const body = JSON.stringify(payload);
  const key = await chooseKey(userId, await fingerprint(body));
  if (key === null) return { kind: "check-last", message: CHECK_LAST_INVOICE };

  let response: Response;
  try {
    response = await fetch("/api/invoices", {
      method: "POST",
      headers: { "Content-Type": "application/json", "Idempotency-Key": key },
      body,
    });
  } catch {
    return { kind: "unanswered", message: NOT_ANSWERED };
  }
  // A cut-off answer cannot be read, and says nothing.
  const answer = await response.json().catch(() => null);
  if (response.ok) {
    const id = answer?.invoice?.id;
    if (typeof id !== "string" || !id) {
      return { kind: "unanswered", message: NOT_ANSWERED };
    }
    forget(userId, key);
    return {
      kind: "made",
      id,
      already: response.headers.get("Idempotent-Replayed") === "true",
    };
  }
  // Refused for what it says. Any other answer, such as being signed out, says
  // nothing about an earlier try.
  if (response.status === 400 || response.status === 404) forget(userId, key);
  return {
    kind: "refused",
    message: apiErrorMessage(answer) ?? `Failed to create invoice (${response.status})`,
  };
}
