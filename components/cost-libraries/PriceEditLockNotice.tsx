/**
 * RA-9101: shown on the cost-library screens to a caller who may not change
 * prices (a technician inside a business). The API refuses those changes
 * (RA-8602), so the screen hides the controls and says why, instead of
 * offering buttons that only answer "forbidden".
 */

export const PRICE_EDIT_LOCK_MESSAGE =
  "Only an owner or manager can change cost libraries. You can view the items, but not add, edit, import or delete them.";

/**
 * Whether the screen may offer price changes, read from the API reply. Only
 * an explicit `true` opens the controls, so a reply without the flag keeps
 * them hidden.
 */
export function canEditPricesFrom(data: unknown): boolean {
  return (
    typeof data === "object" &&
    data !== null &&
    (data as { canEditPrices?: unknown }).canEditPrices === true
  );
}

export function PriceEditLockNotice() {
  return (
    <div
      role="note"
      className="rounded-lg border border-brand-mist dark:border-slate-700/50 bg-brand-cream dark:bg-slate-800/40 px-4 py-3 text-sm text-brand-slate dark:text-slate-300"
    >
      {PRICE_EDIT_LOCK_MESSAGE}
    </div>
  );
}
