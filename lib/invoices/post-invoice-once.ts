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
  /**
   * It was made. A tab that was duplicated is the same form in two places, and
   * the other one may not have been told, so the note stays for its day.
   */
  made?: boolean;
}

const checkLast = ({ name, look }: Made) =>
  `Your last try may already have made ${name}. Look in ${look} for it, then try again if it is not there.`;

const notAnswered = ({ name }: Made) =>
  `We could not confirm ${name} was made. Try again: the same details will not make a second one.`;

const notKept = ({ name, look }: Made) =>
  `This was not sent. This browser is not letting RestoreAssist keep a note of ${name}, so it could be made twice. If you tried it before, look in ${look} for it first. Then allow site data for RestoreAssist, or use another browser.`;

const notSignedIn = ({ look }: Made) =>
  `This was not sent. We could not tell who is signed in. Look in ${look} if you tried it before, then reload the page and try again.`;

export type PostedInvoice =
  /** `already`: an earlier try had made it. */
  | { kind: "made"; id: string; already: boolean }
  /** Nothing was sent, or the answer does not settle it. */
  | { kind: "check-last" | "unanswered" | "refused"; message: string }
  /** What it is made from has changed since it was shown. */
  | { kind: "changed"; message: string };

/** The server keeps an answer for a day. After that the key protects nothing. */
const KEPT_MS = 23 * 60 * 60 * 1000;

const KINDS = ["new-invoice", "new-variation"] as const;

/** What is made, and where its notes are kept: for one person, and one kind. */
interface Made {
  notes: string;
  url: string;
  /** The made invoice's id, from the answer. */
  idOf: (answer: any) => unknown;
  /** What the person calls it, and where they can look for it. */
  name: string;
  look: string;
}

/** True once it is really kept: without that, a reload could make a second one. */
function save(notes: string, sent: UnansweredInvoice): boolean {
  const name = notes + sent.key;
  const value = JSON.stringify(sent);
  try {
    localStorage.setItem(name, value);
    return localStorage.getItem(name) === value;
  } catch {
    return false;
  }
}

/** For a browser that keeps nothing for a tab: each form, while it is open. */
const openDrafts = new Map<string, string>();
const openForms = new Set<string>();

/** This tab's form, the same after a reload, until its invoice is made. */
function thisDraft(notes: string): string {
  const name = `${notes}draft`;
  const draft = openDrafts.get(name) ?? crypto.randomUUID();
  try {
    const kept = sessionStorage.getItem(name) ?? draft;
    sessionStorage.setItem(name, kept);
    return kept;
  } catch {
    openDrafts.set(name, draft);
    return draft;
  }
}

/** The next thing typed in this tab is another form. */
function endDraft(notes: string) {
  const name = `${notes}draft`;
  openDrafts.delete(name);
  try {
    sessionStorage.removeItem(name);
  } catch {
    // It was never kept there.
  }
}

/**
 * Call when a form is opened, and what it gives back when it is closed. A tab
 * duplicated while the form is open is then the same form, and not a second one
 * someone meant to fill in, also when neither was sent before.
 */
function openForm(userId: string, { notes }: Made): () => void {
  if (!userId) return () => {};
  openForms.add(notes);
  thisDraft(notes);
  return () => {
    openForms.delete(notes);
    endDraft(notes);
  };
}

/** It was made. This tab's next invoice is another form. */
function settle(notes: string, key: string) {
  const sent = readUnanswered(notes).find((one) => one.key === key);
  if (!sent || !save(notes, { ...sent, made: true })) forget(notes, key);
  endDraft(notes);
  // Still open, with what was typed since: that is the next one.
  if (openForms.has(notes)) thisDraft(notes);
}

function forget(notes: string, key: string) {
  try {
    localStorage.removeItem(notes + key);
  } catch {
    // It stays, and the same details go out under the same key.
  }
}

function readUnanswered(notes: string): UnansweredInvoice[] {
  try {
    return Object.keys(localStorage)
      .filter((name) => name.startsWith(notes))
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

/**
 * A note of one that was made is of no use after its day. Those of an original
 * nobody opens again would otherwise stay for good.
 */
function forgetMadeLongAgo() {
  for (const kind of KINDS) {
    for (const sent of readUnanswered(`${kind}:`)) {
      if (!sent.made || Date.now() - sent.at <= KEPT_MS) continue;
      try {
        for (const name of Object.keys(localStorage)) {
          if (name.startsWith(`${kind}:`) && name.endsWith(sent.key)) localStorage.removeItem(name);
        }
      } catch {
        // Tried again the next time.
      }
    }
  }
}

/** The key to send these details under, or why they should not be sent. */
function chooseKey(notes: string, details: string): Promise<ChosenKey> {
  return oneTabAtATime(notes, (): ChosenKey => {
    forgetMadeLongAgo();
    const draft = thisDraft(notes);
    // One already made is of use only to a form that sent it. For any other,
    // the same details are another invoice.
    const known = readUnanswered(notes);
    const unanswered = known.filter((sent) => !sent.made || sent.drafts?.includes(draft));
    const isOld = (sent: UnansweredInvoice) => Date.now() - sent.at > KEPT_MS;
    const same = unanswered.find((sent) => sent.details === details);
    if (same && !isOld(same)) {
      const drafts = [...new Set([...(same.drafts ?? []), draft])];
      return save(notes, { ...same, drafts }) ? { key: same.key } : { refused: "not-kept" };
    }
    const unseen = unanswered.filter((sent) => !sent.warned);
    // Too old to be sent again safely, and once warned of, of no more use.
    for (const sent of known.filter(isOld)) forget(notes, sent.key);
    if (unseen.length > 0 || same) {
      for (const sent of unseen) {
        if (!isOld(sent)) save(notes, { ...sent, warned: true });
      }
      return { refused: "check-last" };
    }
    const key = `${notes.split(":")[0]}:${crypto.randomUUID()}`;
    return save(notes, { key, details, at: Date.now(), drafts: [draft] }) ? { key } : { refused: "not-kept" };
  }, () => ({ refused: "not-kept" }));
}

const newInvoice = (userId: string): Made => ({
  notes: `new-invoice:${userId}:`,
  url: "/api/invoices",
  idOf: (answer) => answer?.invoice?.id,
  name: "an invoice",
  look: "your invoices",
});

/** Makes a new invoice, once. */
export const postInvoiceOnce = (userId: string, payload: object) =>
  postOnce(userId, newInvoice(userId), payload);

/** Call when the new invoice form opens, and what it returns when it closes. */
export const openInvoiceForm = (userId: string) => openForm(userId, newInvoice(userId));

const newVariation = (userId: string, invoiceId: string): Made => ({
  notes: `new-variation:${userId}:${invoiceId}:`,
  url: `/api/invoices/${invoiceId}/variations`,
  idOf: (answer) => answer?.variation?.id,
  name: "a variation",
  look: "this invoice's variations",
});

/** Makes a variation of an invoice, once. */
export const postVariationOnce = (userId: string, invoiceId: string, payload: object) =>
  postOnce(userId, newVariation(userId, invoiceId), payload);

/** Call when the variation form opens, and what it returns when it closes. */
export const openVariationForm = (userId: string, invoiceId: string) =>
  openForm(userId, newVariation(userId, invoiceId));

export const CHECK_LAST_INVOICE = checkLast(newInvoice(""));
export const NOT_KEPT = notKept(newInvoice(""));
export const NOT_SIGNED_IN = notSignedIn(newInvoice(""));

/**
 * Makes an invoice so that pressing the button again after a lost answer
 * gives back the first one. The try is kept until the answer names the invoice
 * or clearly refuses it. When the details changed after such a try, nothing is
 * sent the first time, so the person can look for the invoice.
 */
async function postOnce(
  userId: string,
  made: Made,
  payload: object,
): Promise<PostedInvoice> {
  // The note is kept for one person. Without knowing who, it would be shared.
  if (!userId) return { kind: "refused", message: notSignedIn(made) };
  const body = JSON.stringify(payload);
  const chosen = await chooseKey(made.notes, await fingerprint(body));
  if ("refused" in chosen) {
    return chosen.refused === "check-last"
      ? { kind: "check-last", message: checkLast(made) }
      : { kind: "refused", message: notKept(made) };
  }
  const { key } = chosen;

  let response: Response;
  try {
    response = await fetch(made.url, {
      method: "POST",
      headers: { "Content-Type": "application/json", "Idempotency-Key": key },
      body,
    });
  } catch {
    return { kind: "unanswered", message: notAnswered(made) };
  }
  // A cut-off answer cannot be read, and says nothing.
  const answer = await response.json().catch(() => null);
  if (response.ok) {
    const id = made.idOf(answer);
    if (typeof id !== "string" || !id) {
      return { kind: "unanswered", message: notAnswered(made) };
    }
    settle(made.notes, key);
    return {
      kind: "made",
      id,
      already: response.headers.get("Idempotent-Replayed") === "true",
    };
  }
  // Refused for what it says, or for what has changed since. Any other answer,
  // such as being signed out, says nothing about an earlier try.
  if ([400, 404, 412].includes(response.status)) forget(made.notes, key);
  return {
    kind: response.status === 412 ? "changed" : "refused",
    message: apiErrorMessage(answer) ?? `Failed to make ${made.name} (${response.status})`,
  };
}
