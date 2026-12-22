/**
 * "Spread the cost" link-out for large invoices (founder, 17/12/2026).
 *
 * Shown to the homeowner only when all of these hold:
 *   - FINANCE_PARTNER_URL is set on this server to an https URL. Each
 *     business runs its own copy of RestoreAssist, so each sets its own
 *     partner (none is set by default, so nothing shows);
 *   - the amount owing is at least FINANCE_MIN_CENTS ($2,750);
 *   - the invoice is in AUD or NZD.
 *
 * RestoreAssist only links out. No customer data is sent to the partner.
 */

import { readEnv } from "@/lib/env";

export const FINANCE_MIN_CENTS = 275_000;
const FINANCE_CURRENCIES = new Set(["AUD", "NZD"]);

export function getFinancePartnerUrl(
  amountDueCents: number,
  currency: string,
  env: { FINANCE_PARTNER_URL?: string } = { FINANCE_PARTNER_URL: readEnv("FINANCE_PARTNER_URL") },
): string | null {
  const raw = env.FINANCE_PARTNER_URL?.trim();
  if (!raw) return null;
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return null;
  }
  if (url.protocol !== "https:") return null;
  if (!Number.isFinite(amountDueCents) || amountDueCents < FINANCE_MIN_CENTS) return null;
  if (!FINANCE_CURRENCIES.has(currency.toUpperCase())) return null;
  return url.toString();
}
