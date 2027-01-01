/**
 * Where a page of a list ended: the date and id of the last one on it. Only text
 * that placeOf could have written is read back.
 */
export const placeOf = (at: Date, id: string) => `${at.toISOString()}_${id}`;

export function readPlace(after: string): { at: Date; id: string } | null {
  const cut = after.indexOf("_");
  const at = new Date(after.slice(0, Math.max(cut, 0)));
  const id = after.slice(cut + 1);
  return cut > 0 && /^[\w-]+$/.test(id) && !Number.isNaN(at.getTime()) && placeOf(at, id) === after
    ? { at, id }
    : null;
}
