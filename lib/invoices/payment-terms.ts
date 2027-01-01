/**
 * Payment terms: how and when each client pays the restorer.
 *
 * Founder rulings, Phill McGurk, 17/12/2026: "There's no set way. It's their
 * business, it's just a tool, they choose how they set it up." A business sets
 * a default, each client carries its own type (private, commercial, insurer or
 * other) and its own terms, and a single job can override both. RestoreAssist
 * works either way: billing the homeowner, or billing an insurer the restorer
 * has a contract with.
 *
 * This module is the one owner of terms: validation, which terms apply to a
 * job, the due date they set, the deposit they ask for, and the sentence the
 * client reads on the quote and invoice. Money stays in cents.
 */

/** Mirrors the Prisma enum `ClientKind` (Client.clientKind, #2923): one owner for client type. */
export const CLIENT_TYPES = ["PRIVATE", "COMMERCIAL", "INSURER", "OTHER"] as const;
export type ClientType = (typeof CLIENT_TYPES)[number];

export const CLIENT_TYPE_LABELS: Record<ClientType, string> = {
  PRIVATE: "Private (homeowner or tenant)",
  COMMERCIAL: "Commercial",
  INSURER: "Insurer you have an agreement with",
  OTHER: "Other",
};

/**
 * DEPOSIT: a percentage up front, the balance on completion at net days.
 * UPFRONT: the whole amount before work starts.
 * NET_DAYS: due N days from the invoice date.
 */
export const TERMS_TYPES = ["DEPOSIT", "UPFRONT", "NET_DAYS"] as const;
export type TermsType = (typeof TERMS_TYPES)[number];

export const DEFAULT_NET_DAYS = 30;
const MAX_NET_DAYS = 180;

export interface PaymentTerms {
  type: TermsType;
  /** Whole percent, 1 to 99. Only for DEPOSIT. */
  depositPercent: number | null;
  /** Days from invoice to due. For DEPOSIT this is the balance; ignored for UPFRONT. */
  netDays: number;
  /** Free text: the agreement the restorer has with this client (for example an insurer contract). */
  note: string | null;
}

/** Stored shape: every field nullable, null meaning "use the level above". */
export interface StoredTerms {
  termsType: string | null;
  depositPercent: number | null;
  netDays: number | null;
  termsNote?: string | null;
}

export const BUSINESS_DEFAULT_TERMS: PaymentTerms = {
  type: "NET_DAYS",
  depositPercent: null,
  netDays: DEFAULT_NET_DAYS,
  note: null,
};

export type TermsValidation =
  | { ok: true; value: StoredTerms }
  | { ok: false; error: string };

function isTermsType(v: unknown): v is TermsType {
  return (TERMS_TYPES as readonly unknown[]).includes(v);
}

/**
 * Validate terms sent from a settings form. `allowInherit` lets a client or a
 * job leave terms blank so the level above applies; the business default must
 * be complete.
 */
export function validateTerms(
  body: Record<string, unknown>,
  allowInherit: boolean,
): TermsValidation {
  const rawType = body.termsType ?? null;
  if (rawType === null || rawType === "") {
    if (allowInherit) {
      return {
        ok: true,
        value: { termsType: null, depositPercent: null, netDays: null, termsNote: null },
      };
    }
    return { ok: false, error: "Choose how clients pay by default" };
  }
  if (!isTermsType(rawType)) {
    return { ok: false, error: `Unknown payment terms "${String(rawType)}"` };
  }

  let depositPercent: number | null = null;
  if (rawType === "DEPOSIT") {
    const p = Number(body.depositPercent);
    if (!Number.isInteger(p) || p < 1 || p > 99) {
      return { ok: false, error: "A deposit is a whole percentage from 1 to 99" };
    }
    depositPercent = p;
  }

  let netDays: number | null = null;
  if (rawType !== "UPFRONT") {
    const raw = body.netDays;
    const d = raw === null || raw === undefined || raw === "" ? DEFAULT_NET_DAYS : Number(raw);
    if (!Number.isInteger(d) || d < 0 || d > MAX_NET_DAYS) {
      return { ok: false, error: `Days to pay is a whole number from 0 to ${MAX_NET_DAYS}` };
    }
    netDays = d;
  }

  const noteRaw = typeof body.termsNote === "string" ? body.termsNote.trim() : "";
  return {
    ok: true,
    value: {
      termsType: rawType,
      depositPercent,
      netDays,
      termsNote: noteRaw ? noteRaw.slice(0, 500) : null,
    },
  };
}

function fromStored(s: StoredTerms | null | undefined): PaymentTerms | null {
  if (!s || !isTermsType(s.termsType)) return null;
  return {
    type: s.termsType,
    depositPercent: s.termsType === "DEPOSIT" ? s.depositPercent ?? null : null,
    netDays: s.netDays ?? DEFAULT_NET_DAYS,
    note: s.termsNote ?? null,
  };
}

/**
 * The terms that apply to a job: the job's override, else the client's terms,
 * else the business default, else 30 days from invoice.
 */
export function resolveTerms(levels: {
  job?: StoredTerms | null;
  client?: StoredTerms | null;
  business?: StoredTerms | null;
}): PaymentTerms & { source: "job" | "client" | "business" | "default" } {
  const job = fromStored(levels.job);
  if (job) return { ...job, source: "job" };
  const client = fromStored(levels.client);
  if (client) return { ...client, source: "client" };
  const business = fromStored(levels.business);
  if (business) return { ...business, source: "business" };
  return { ...BUSINESS_DEFAULT_TERMS, source: "default" };
}

const DAY_MS = 86_400_000;

/**
 * Due date for an invoice under these terms. A deposit invoice and an
 * up-front invoice are due on the day they are issued: work waits on them.
 */
export function dueDateFor(
  terms: PaymentTerms,
  invoiceDate: Date,
  kind: "deposit" | "final" = "final",
): Date {
  if (kind === "deposit" || terms.type === "UPFRONT") {
    return new Date(invoiceDate.getTime());
  }
  return new Date(invoiceDate.getTime() + terms.netDays * DAY_MS);
}

/** Deposit in cents for a total in cents, rounded to the nearest cent. */
export function depositCents(totalCents: number, terms: PaymentTerms): number {
  if (terms.type !== "DEPOSIT" || !terms.depositPercent) return 0;
  return Math.round((totalCents * terms.depositPercent) / 100);
}

/** The sentence a client reads on the quote and the invoice. */
export function termsSentence(terms: PaymentTerms): string {
  let s: string;
  switch (terms.type) {
    case "UPFRONT":
      s = "Payment in full is due before work starts.";
      break;
    case "DEPOSIT":
      s =
        `A ${terms.depositPercent}% deposit is due on acceptance, before work starts. ` +
        (terms.netDays === 0
          ? "The balance is due on completion."
          : `The balance is due ${terms.netDays} days from the final invoice.`);
      break;
    default:
      s =
        terms.netDays === 0
          ? "Payment is due on receipt of this invoice."
          : `Payment is due ${terms.netDays} days from the invoice date.`;
  }
  return terms.note ? `${s} ${terms.note}` : s;
}
