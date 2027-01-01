/**
 * What is wrong with the lines on an invoice form, or null. Every line counts
 * in the total on screen, so a line that is not finished is named rather than
 * left out of what is saved.
 */
export function lineItemsError(
  lines: Array<{ description: string; quantity: number; unitPrice: number }>,
  /** A variation that only takes work off its original has no price above 0. */
  isVariation = false,
): string | null {
  for (const [index, line] of lines.entries()) {
    if (!line.description.trim()) {
      return `Line ${index + 1} needs a description, or remove it`;
    }
    if (!(line.quantity > 0) || !Number.isFinite(line.quantity)) {
      return `Line ${index + 1} needs a quantity above 0, or remove it`;
    }
    if (!Number.isFinite(line.unitPrice)) {
      return `Line ${index + 1} needs a price`;
    }
  }
  return lines.some((line) => line.unitPrice > 0 || (isVariation && line.unitPrice < 0))
    ? null
    : "At least one line needs a price";
}
