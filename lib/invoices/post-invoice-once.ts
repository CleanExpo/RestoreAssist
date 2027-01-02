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
  /** The forms it was sent from. Each is one invoice someone meant to make. */
  drafts?: string[];
  /** It was made, but another of those forms has not been told yet. */
  made?: boolean;
}

export const CHECK_LAST_INVOICE =
  "Your last try may already have made an invoice. Look in your invoices for it, then try again if it is not there.";

const NOT_ANSWERED =
  "We could not confirm the invoice was made. Try again: the same details will not make a second one.";

export const NOT_KEPT =
  "This was not sent. This browser is not letting RestoreAssist keep a note of the invoice, so it could be made twice. If you tried it before, look in your invoices for it first. Then allow site data for RestoreAssist, or use another browser.";

export const NOT_SIGNED_IN =
  "This was not sent. We could not tell who is signed in. Look in your invoices if you tried it before, then reload the page and try again.";

export type PostedInvoice =
  /** `already`: an earlier try had made it. */
  | { kind: "made"; id: string; already: boolean }
  /** Nothing was sent, or the answer does not settle it. */
  | { kind: "check-last" | "unanswered" | "refused"; message: string };

/** The server keeps an answer for a day. After that the key protects nothing. */
const KEPT_MS = 23 * 60 * 60 * 1000;

const prefix = (userId: string) => `new-invoice:${userId}:`;

/** True once it is really kept: without that, a reload could make a second one. */
function save(userId: string, sent: UnansweredInvoice): boolean {
  const name = prefix(userId) + sent.key;
  const value = JSON.stringify(sent);
  try {
    localStorage.setItem(name, value);
    return localStorage.getItem(name) === value;
  } catch {
    return false;
  }
}

/** This tab's form, the same after a reload, until its invoice is made. */
function thisDraft(userId: string): string {
  const name = `${prefix(userId)}draft`;
  try {
    const draft = sessionStorage.getItem(name) ?? crypto.randomUUID();
    sessionStorage.setItem(name, draft);
    return draft;
  } catch {
    return "";
  }
}

/** This form's invoice was made. Another form that sent it too may still ask. */
function settle(userId: string, key: string) {
  const draft = thisDraft(userId);
  const sent = readUnanswered(userId).find((one) => one.key === key);
  const drafts = sent?.drafts?.filter((other) => other !== draft) ?? [];
  if (!sent || drafts.length === 0 || !save(userId, { ...sent, drafts, made: true })) {
    forget(userId, key);
  }
  try {
    sessionStorage.removeItem(`${prefix(userId)}draft`);
  } catch {
    // The next invoice is then taken for this one only if it is the same.
  }
}

function forget(userId: string, key: string) {
  try {
    localStorage.removeItem(prefix(userId) + key);
  } catch {
    // It stays, and the same details go out under the same key.
  }
}

function readUnanswered(userId: string): UnansweredInvoice[] {
  try {
    return Object.keys(localStorage)
      .filter((name) => name.startsWith(prefix(userId)))
      .flatMap((name) => {
        try {
          const sent = JSON.parse(localStorage.getItem(name) ?? "null");
          return typeof sent?.key === "string" &&
            typeof sent.details === "string" &&
            typeof sent.at === "number"
            ? [sent as UnansweredInvoice]
            : [];
        } catch {
          return [];
        }
      });
  } catch {
    return [];
  }
}

async function fingerprint(body: string): Promise<string> {
  const bytes = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(body));
  return [...new Uint8Array(bytes)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

type ChosenKey = { key: string } | { refused: "check-last" | "not-kept" };

/** The key to send these details under, or why they should not be sent. */
function chooseKey(userId: string, details: string): Promise<ChosenKey> {
  return oneTabAtATime(prefix(userId), (): ChosenKey => {
    const draft = thisDraft(userId);
    // One already made is of use only to a form that sent it. For any other,
    // the same details are another invoice.
    const known = readUnanswered(userId);
    const unanswered = known.filter((sent) => !sent.made || sent.drafts?.includes(draft));
    const isOld = (sent: UnansweredInvoice) => Date.now() - sent.at > KEPT_MS;
    const same = unanswered.find((sent) => sent.details === details);
    if (same && !isOld(same)) {
      const drafts = [...new Set([...(same.drafts ?? []), draft])];
      return save(userId, { ...same, drafts }) ? { key: same.key } : { refused: "not-kept" };
    }
    const unseen = unanswered.filter((sent) => !sent.warned);
    // Too old to be sent again safely, and once warned of, of no more use.
    for (const sent of known.filter(isOld)) forget(userId, sent.key);
    if (unseen.length > 0 || same) {
      for (const sent of unseen) {
        if (!isOld(sent)) save(userId, { ...sent, warned: true });
      }
      return { refused: "check-last" };
    }
    const key = `new-invoice:${crypto.randomUUID()}`;
    return save(userId, { key, details, at: Date.now(), drafts: [draft] }) ? { key } : { refused: "not-kept" };
  }, () => ({ refused: "not-kept" }));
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
  // The note is kept for one person. Without knowing who, it would be shared.
  if (!userId) return { kind: "refused", message: NOT_SIGNED_IN };
  const body = JSON.stringify(payload);
  const chosen = await chooseKey(userId, await fingerprint(body));
  if ("refused" in chosen) {
    return chosen.refused === "check-last"
      ? { kind: "check-last", message: CHECK_LAST_INVOICE }
      : { kind: "refused", message: NOT_KEPT };
  }
  const { key } = chosen;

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
    settle(userId, key);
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
