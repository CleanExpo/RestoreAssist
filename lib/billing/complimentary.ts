/**
 * The marks a Founding Trial grant leaves. Kept on their own, with no database
 * import, because browser code reads the add-on one (addon-access.ts).
 */

/** `stripePriceId` value that marks an entitlement as a free grant. */
export const COMPLIMENTARY_PRICE_ID = "complimentary:founding-trial";

export function isComplimentaryEntitlement(
  row: { stripePriceId?: string | null } | null | undefined,
): boolean {
  return row?.stripePriceId === COMPLIMENTARY_PRICE_ID;
}

/**
 * Written on the owner with every grant that puts them on the free base plan.
 * The add-on rows cannot carry this alone: a business that pays for every
 * add-on keeps its own rows, so the grant leaves no complimentary one.
 */
export const FOUNDING_TRIAL_GRANTED_EVENT = "FOUNDING_TRIAL_GRANTED";

/**
 * Written instead when the owner already pays or has lifetime access: they get the
 * free add-ons and no trial. It says whose grant a workspace's add-ons came from,
 * so closing an earlier owner's trial leaves them on.
 */
export const FOUNDING_TRIAL_ADDONS_GRANTED_EVENT = "FOUNDING_TRIAL_ADDONS_GRANTED";
