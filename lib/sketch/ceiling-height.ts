/**
 * The one ceiling-height rule for every reader and writer: the editor input,
 * the sketch save, the SketchRoom row and both estimate paths. A height
 * outside 1.8–8 m (AU/NZ buildings) is refused at entry and never billed.
 * Pure: safe to import from client components.
 */
export const MIN_CEILING_HEIGHT_M = 1.8;
export const MAX_CEILING_HEIGHT_M = 8;

export const CEILING_HEIGHT_RANGE_TEXT = `between ${MIN_CEILING_HEIGHT_M} m and ${MAX_CEILING_HEIGHT_M} m`;

/** True for a finite height within 1.8–8 m. */
export function isSaneCeilingHeightM(h: unknown): h is number {
  return (
    typeof h === "number" &&
    Number.isFinite(h) &&
    h >= MIN_CEILING_HEIGHT_M &&
    h <= MAX_CEILING_HEIGHT_M
  );
}
