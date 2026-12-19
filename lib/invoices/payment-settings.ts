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
import { isFinal } from "@/lib/invoice-status";
import {
  getOrganizationOwner,
  getResourceTenantOwner,
} from "@/lib/organization-credits";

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
  /** Send payments recorded here to Xero (Bookkeeping add-on). */
  pushPaymentsToXero: boolean;
  /** Xero bank account code payments are received into. */
  xeroPaymentAccountCode: string | null;
}

export type ValidationResult =
  | { ok: true; value: PaymentSettingsInput }
  | { ok: false; error: string };

const MAX_TEXT = 500;

function text(v: unknown, max = 120): string | null {
  if (v === null || v === undefined) return null;
  if (typeof v !== "string") return null;
  const t = v.trim();
  if (!t) return null;
  return t.slice(0, max);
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

  const bsbRaw = text(b.bankBsb, 20);
  const bsb = bsbRaw ? bsbRaw.replace(/[\s-]/g, "") : null;
  if (bsb !== null && !/^\d{6}$/.test(bsb)) {
    return { ok: false, error: "A BSB is 6 digits" };
  }
  const acctRaw = text(b.bankAccountNumber, 30);
  const acct = acctRaw ? acctRaw.replace(/[\s-]/g, "") : null;
  if (acct !== null && !/^\d{5,16}$/.test(acct)) {
    return { ok: false, error: "An account number is 5 to 16 digits" };
  }
  const value: PaymentSettingsInput = {
    acceptedMethods: methods,
    bankAccountName: text(b.bankAccountName),
    bankBsb: bsb,
    bankAccountNumber: acct,
    payId: text(b.payId),
    instructions: text(b.instructions, MAX_TEXT),
    remindersEnabled: b.remindersEnabled === true,
    pushPaymentsToXero: b.pushPaymentsToXero === true,
    xeroPaymentAccountCode: text(b.xeroPaymentAccountCode, 10),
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
 * proven nothing is printed. Nothing is printed either once no money is
 * wanted: paid, cancelled, written off or refunded.
 */
export async function howToPayForInvoice(invoice: {
  userId: string;
  createdAt: Date;
  invoiceNumber: string;
  status: string;
  amountDue: number;
}): Promise<string[]> {
  if (invoice.amountDue <= 0 || isFinal(invoice.status)) return [];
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
