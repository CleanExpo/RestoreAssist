/**
 * RA-8756: the one deletion rule for every child list the inspection draft
 * save (`app/api/inspections/[id]/draft-snapshot`) reconciles: ambient
 * readings, moisture readings, affected areas and scope lines.
 *
 * A draft save may delete only rows the form loaded (or saved before) and no
 * longer holds. A row the form never loaded was written by another screen
 * since: the scope screen, the equipment calculator, AI scope generation, a
 * field capture. It is not the form's to remove, so it is never named here.
 *
 * `baseIds` absent means the client did not say what it loaded for this list
 * (an older form). Nothing can be told apart, so nothing is deleted.
 *
 * Callers keep the `deleteMany` in the route and pass this result as
 * `id: { in: ... }`, so the delete is always bounded by an explicit id list
 * and an empty list deletes nothing.
 */
export function droppedRowIds(
  baseIds: readonly string[] | undefined,
  keptIds: readonly string[],
): string[] {
  if (!baseIds) return [];
  const kept = new Set(keptIds);
  return [...new Set(baseIds.filter((baseId) => !kept.has(baseId)))];
}

/**
 * RA-8756: the same rule, for writes. `storedHeldIds` are the ids the save
 * sends that already exist on this job. A save may update a stored row only
 * when it names that row in the list's `baseIds`: the form records every id it
 * sends there before sending, so a stored row it holds without naming is one
 * it never loaded and has no claim to. The route refuses the whole save when
 * this returns anything, before it writes.
 *
 * `baseIds` absent claims nothing, so every stored row held is named.
 */
export function unclaimedRowIds(
  baseIds: readonly string[] | undefined,
  storedHeldIds: readonly string[],
): string[] {
  const claimed = new Set(baseIds ?? []);
  return [...new Set(storedHeldIds.filter((rowId) => !claimed.has(rowId)))];
}
