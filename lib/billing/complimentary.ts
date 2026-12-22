/**
 * The mark on an add-on given free with the Founding Trial. Kept on its own,
 * with no database import, because browser code reads it (addon-access.ts).
 */

/** `stripePriceId` value that marks an entitlement as a free grant. */
export const COMPLIMENTARY_PRICE_ID = "complimentary:founding-trial";

export function isComplimentaryEntitlement(
  row: { stripePriceId?: string | null } | null | undefined,
): boolean {
  return row?.stripePriceId === COMPLIMENTARY_PRICE_ID;
}
