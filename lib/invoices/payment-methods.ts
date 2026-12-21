/**
 * Payment methods a business can offer its clients. No server imports, so the
 * settings page can use it in the browser. The settings logic lives in
 * ./payment-settings.ts.
 */
import type { PaymentMethod } from "@prisma/client";

/** Methods a business can offer that are recorded by hand. */
export const OFFERABLE_METHODS = [
  "BANK_TRANSFER",
  "CASH",
  "CHEQUE",
  "CREDIT_CARD",
  "PAYPAL",
  "OTHER",
] as const satisfies readonly PaymentMethod[];
export type OfferableMethod = (typeof OFFERABLE_METHODS)[number];

export const METHOD_LABELS: Record<OfferableMethod, string> = {
  BANK_TRANSFER: "Bank transfer",
  CASH: "Cash",
  CHEQUE: "Cheque",
  CREDIT_CARD: "Card over the phone or in person",
  PAYPAL: "PayPal",
  OTHER: "Other",
};

