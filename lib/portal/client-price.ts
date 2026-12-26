import { formatMoney } from "@/lib/locale/format";
import { isSupportedCountry } from "@/lib/locale/organization-locale";

/**
 * RA-8455: the one owner of what a client is shown of a price they are asked
 * to approve. Today that is the total including GST. To show every line,
 * add the lines here and to ClientPriceSummary; no route or page decides it.
 */
export type ClientPrice = {
  /** What the client saw. Sent back with their answer. */
  totalCents: number;
  /** The same figure as text, in the business's own currency. */
  totalText: string;
};

export const approvalAmountCents = (amount: number | null) =>
  amount === null ? null : Math.round(amount * 100);

export function clientPriceForApproval(
  approval: { approvalType: string; amount: number | null },
  country: unknown,
): ClientPrice | null {
  const totalCents = approvalAmountCents(approval.amount);
  if (approval.approvalType !== "COST_ESTIMATE" || totalCents === null) {
    return null;
  }
  // Both countries write their own dollars as "$2,677.14", so a business with
  // no country saved still shows the right text and never hides a price asked.
  return {
    totalCents,
    totalText: formatMoney(totalCents, isSupportedCountry(country) ? country : "AU"),
  };
}
