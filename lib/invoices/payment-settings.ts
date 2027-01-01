/**
 * How a business takes payment from its clients.
 *
 * Founder ruling, Phill McGurk, 17/12/2026: every licence records invoice
 * payments, and "the client has the ability to set how they take payment from
 * the client". This module is the one owner of that setting: validation, the
 * read for an invoice, and the lines shown to the client on the invoice.
 *
 * Card payments online need the PAYMENTS add-on and the business's own Stripe
 * account; they are not configured here.
 */
import { prisma } from "@/lib/prisma";
import { isAwaitingPayment } from "@/lib/invoice-status";
import {
  getOrganizationOwner,
  getResourceTenantOwner,
} from "@/lib/organization-credits";

import { validateTerms } from "./payment-terms";
import {
  METHOD_LABELS,
  OFFERABLE_METHODS,
  type OfferableMethod,
} from "./payment-methods";

export { METHOD_LABELS, OFFERABLE_METHODS, type OfferableMethod };

export interface PaymentSettingsInput {
  acceptedMethods: OfferableMethod[];
  bankAccountName: string | null;
  bankBsb: string | null;
  bankAccountNumber: string | null;
  payId: string | null;
  instructions: string | null;
  /** Automatic reminders for unpaid invoices; off unless switched on. */
  remindersEnabled: boolean;
  /** Default payment terms (null = 30 days from invoice). See payment-terms.ts. */
  termsType: string | null;
  depositPercent: number | null;
  netDays: number | null;
  termsNote: string | null;
  /** Send payments recorded here to Xero (Bookkeeping add-on). */
  pushPaymentsToXero: boolean;
  /** Xero bank account code payments are received into. */
  xeroPaymentAccountCode: string | null;
}

export type ValidationResult =
  | { ok: true; value: PaymentSettingsInput }
  | { ok: false; error: string };

/** Text fields, what the owner calls them, and the longest each may be. */
const TEXT_FIELDS = {
  bankAccountName: ["The account name", 120],
  bankBsb: ["The BSB", 20],
  bankAccountNumber: ["The account number", 30],
  payId: ["The PayID", 120],
  instructions: ["The note to clients", 500],
  xeroPaymentAccountCode: ["The Xero account code", 10],
} as const;

/**
 * Why a text field cannot be saved as sent, or null. Refused, never cut short
 * or dropped: a shortened PayID or account name is a wrong one (RA-9211).
 */
function textProblem(b: Record<string, unknown>): string | null {
  for (const [field, [label, max]] of Object.entries(TEXT_FIELDS)) {
    const v = b[field];
    if (v === null || v === undefined) continue;
    if (typeof v !== "string") return `${label} must be text`;
    if (v.trim().length > max) return `${label} can be up to ${max} characters`;
  }
  return null;
}

/** The trimmed text, or null when empty. Checked by textProblem first. */
function text(v: unknown): string | null {
  return typeof v === "string" && v.trim() ? v.trim() : null;
}

/**
 * Validate a settings payload. Digits are checked by shape only: an
 * Australian BSB is 6 digits; an account number is 5 to 16 digits so a
 * New Zealand account (bank, branch, account and suffix) also fits.
 */
export function validatePaymentSettings(body: unknown): ValidationResult {
  if (!body || typeof body !== "object") {
    return { ok: false, error: "Send the payment settings as a JSON object" };
  }
  const b = body as Record<string, unknown>;
  const rawMethods = Array.isArray(b.acceptedMethods) ? b.acceptedMethods : [];
  const methods: OfferableMethod[] = [];
  for (const m of rawMethods) {
    if (!(OFFERABLE_METHODS as readonly unknown[]).includes(m)) {
      return {
        ok: false,
        error: `Unknown payment method "${String(m)}". Use one of: ${OFFERABLE_METHODS.join(", ")}`,
      };
    }
    if (!methods.includes(m as OfferableMethod)) methods.push(m as OfferableMethod);
  }
  if (methods.length === 0) {
    return { ok: false, error: "Choose at least one way clients can pay" };
  }

  const problem = textProblem(b);
  if (problem) return { ok: false, error: problem };

  const bsbRaw = text(b.bankBsb);
  const bsb = bsbRaw ? bsbRaw.replace(/[\s-]/g, "") : null;
  if (bsb !== null && !/^\d{6}$/.test(bsb)) {
    return { ok: false, error: "A BSB is 6 digits" };
  }
  const acctRaw = text(b.bankAccountNumber);
  const acct = acctRaw ? acctRaw.replace(/[\s-]/g, "") : null;
  if (acct !== null && !/^\d{5,16}$/.test(acct)) {
    return { ok: false, error: "An account number is 5 to 16 digits" };
  }
  const terms = validateTerms(b, true);
  if (!terms.ok) return { ok: false, error: terms.error };
  const value: PaymentSettingsInput = {
    termsType: terms.value.termsType,
    depositPercent: terms.value.depositPercent,
    netDays: terms.value.netDays,
    termsNote: terms.value.termsNote ?? null,
    acceptedMethods: methods,
    bankAccountName: text(b.bankAccountName),
    bankBsb: bsb,
    bankAccountNumber: acct,
    payId: text(b.payId),
    instructions: text(b.instructions),
    remindersEnabled: b.remindersEnabled === true,
    pushPaymentsToXero: b.pushPaymentsToXero === true,
    xeroPaymentAccountCode: text(b.xeroPaymentAccountCode),
  };
  if (
    value.xeroPaymentAccountCode !== null &&
    !/^[A-Za-z0-9.-]{1,10}$/.test(value.xeroPaymentAccountCode)
  ) {
    return { ok: false, error: "A Xero account code is up to 10 letters or digits" };
  }
  if (value.pushPaymentsToXero && !value.xeroPaymentAccountCode) {
    return {
      ok: false,
      error: "Sending payments to Xero needs the Xero bank account code they are paid into",
    };
  }
  if (
    methods.includes("BANK_TRANSFER") &&
    !value.bankAccountNumber &&
    !value.payId
  ) {
    return {
      ok: false,
      error:
        "Bank transfer needs an account number or a PayID so clients know where to pay",
    };
  }
  return { ok: true, value };
}

export const PAYMENT_SETTINGS_SELECT = {
  acceptedMethods: true,
  bankAccountName: true,
  bankBsb: true,
  bankAccountNumber: true,
  payId: true,
  instructions: true,
  remindersEnabled: true,
  termsType: true,
  depositPercent: true,
  netDays: true,
  termsNote: true,
  pushPaymentsToXero: true,
  pushPaymentsFrom: true,
  xeroPaymentAccountCode: true,
} as const;

/**
 * The business this user works in now: for the settings page only. For an
 * invoice ask howToPayForInvoice, because its author may have moved business.
 */
export async function paymentSettingsOwnerId(userId: string): Promise<string> {
  return (await getOrganizationOwner(userId)) ?? userId;
}

/**
 * The "How to pay" lines for one invoice; the only way an invoice may read a
 * business's bank details (RA-9211).
 *
 * The business is the one that raised the invoice (getResourceTenantOwner,
 * RA-7893), not the one its author works in today: bank details of the wrong
 * business would send the client's money to it. When the business cannot be
 * proven nothing is printed. Nothing is printed either when no money is
 * wanted: a draft, or paid, cancelled, written off or refunded.
 */
export async function howToPayForInvoice(invoice: {
  userId: string;
  createdAt: Date;
  invoiceNumber: string;
  status: string;
  amountDue: number;
}): Promise<string[]> {
  if (!isAwaitingPayment(invoice)) return [];
  const ownerId = await getResourceTenantOwner(invoice.userId, invoice.createdAt);
  if (!ownerId) return [];
  const settings = await prisma.businessPaymentSettings.findUnique({
    where: { userId: ownerId },
    select: PAYMENT_SETTINGS_SELECT,
  });
  return howToPayLines(settings, invoice.invoiceNumber);
}

function formatBsb(bsb: string): string {
  return `${bsb.slice(0, 3)}-${bsb.slice(3)}`;
}

/**
 * The "How to pay" lines a client sees on an invoice. Plain strings so the
 * PDF, the public page and the email all print the same thing.
 */
export function howToPayLines(
  settings: {
    acceptedMethods: readonly string[];
    bankAccountName: string | null;
    bankBsb: string | null;
    bankAccountNumber: string | null;
    payId: string | null;
    instructions: string | null;
  } | null,
  invoiceNumber?: string,
): string[] {
  if (!settings) return [];
  const lines: string[] = [];
  const offered = settings.acceptedMethods.filter((m): m is OfferableMethod =>
    (OFFERABLE_METHODS as readonly string[]).includes(m),
  );
  if (offered.includes("BANK_TRANSFER")) {
    if (settings.bankAccountName) lines.push(`Account name: ${settings.bankAccountName}`);
    if (settings.bankBsb) lines.push(`BSB: ${formatBsb(settings.bankBsb)}`);
    if (settings.bankAccountNumber) lines.push(`Account number: ${settings.bankAccountNumber}`);
    if (settings.payId) lines.push(`PayID: ${settings.payId}`);
    if (invoiceNumber) lines.push(`Reference: ${invoiceNumber}`);
  }
  const others = offered.filter((m) => m !== "BANK_TRANSFER");
  if (others.length > 0) {
    lines.push(`Also accepted: ${others.map((m) => METHOD_LABELS[m]).join(", ")}`);
  }
  if (settings.instructions) {
    lines.push(
      ...settings.instructions
        .split(/\r\n|\r|\n/)
        .map((line) => line.trim())
        .filter(Boolean),
    );
  }
  return lines;
}
