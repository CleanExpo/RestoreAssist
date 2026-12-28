/**
 * Whether a saved estimate still prices the scope as it is selected now.
 *
 * The estimate is a copy made when it was generated. Selecting, deselecting or
 * changing an item afterwards doesn't touch it, so anything that prints the two
 * together has to compare them first.
 */
import { defaultDescription, NO_RATE_PREFIX } from "@/lib/estimate-lines";

export interface PricedLine {
  scopeItemId: string | null;
  description: string;
  quantity: number;
  subtotal: number;
  contingency: number | null;
}

export interface SelectedItem {
  id: string;
  itemType: string;
  description: string;
  quantity: number | null;
}

export type LineMatch<Item> =
  /** The item this line prices, as it stands now. */
  | { kind: "current"; item: Item }
  /** Prices an item that has been changed since, if it is known which. */
  | { kind: "changed"; item?: Item }
  /** Made before lines named their item, and more than one has these words. */
  | { kind: "unclear" }
  /** Prices nothing that is selected now. */
  | { kind: "gone" }
  /** A charge for the whole job, such as the contingency. */
  | { kind: "job" };

const plain = (text: string) => text.trim().replace(/\s+/g, " ").toLowerCase();

/** An item's words as the estimate writes them. */
const wordsOf = (item: SelectedItem) => plain(item.description || defaultDescription(item.itemType));

/** A line's words, without the note that its item had no rate. */
function lineWords(line: PricedLine): string {
  const note = `${NO_RATE_PREFIX}: `;
  return plain(line.description.startsWith(note) ? line.description.slice(note.length) : line.description);
}

/** An item with no quantity was priced at a usual one, which can't be compared. */
const sameQuantity = (line: PricedLine, item: SelectedItem) =>
  !item.quantity || item.quantity === line.quantity;

const isJobCharge = (line: PricedLine) =>
  !line.scopeItemId && (line.contingency ?? 0) > 0 && line.subtotal === 0;

/**
 * Matches each line to the selected item it prices, one line to an item, and
 * lists the selected items no line prices. `current` is true only when every
 * line and every item is accounted for.
 */
export function matchEstimate<Line extends PricedLine, Item extends SelectedItem>(
  lines: Line[],
  items: Item[],
): { lines: Array<{ line: Line; match: LineMatch<Item> }>; unpriced: Item[]; current: boolean } {
  const left = new Set(items);
  const matches = new Map<Line, LineMatch<Item>>();

  // Lines that name their item go first, so that none loses it to a guess.
  for (const line of lines) {
    if (isJobCharge(line)) matches.set(line, { kind: "job" });
    if (!line.scopeItemId) continue;
    const item = items.find((i) => i.id === line.scopeItemId);
    if (!item || !left.delete(item)) matches.set(line, { kind: "gone" });
    else {
      const same = wordsOf(item) === lineWords(line) && sameQuantity(line, item);
      matches.set(line, { kind: same ? "current" : "changed", item });
    }
  }

  // The rest go by their words. Where several items share them, a line can't
  // say which it prices, but it does account for one of them.
  const unnamed = lines.filter((line) => !matches.has(line));
  for (const words of new Set(unnamed.map(lineWords))) {
    const same = unnamed.filter((line) => lineWords(line) === words);
    const candidates = [...left].filter((item) => wordsOf(item) === words);
    const sure = candidates.length === 1 && same.length === 1;
    for (const line of same) {
      const item = candidates.find((i) => left.has(i) && sameQuantity(line, i)) ??
        candidates.find((i) => left.has(i));
      if (!item) {
        matches.set(line, { kind: "gone" });
        continue;
      }
      left.delete(item);
      if (!sameQuantity(line, item)) matches.set(line, { kind: "changed", ...(sure && { item }) });
      else matches.set(line, sure ? { kind: "current", item } : { kind: "unclear" });
    }
  }

  const matched = lines.map((line) => ({ line, match: matches.get(line)! }));
  return {
    lines: matched,
    unpriced: [...left],
    current: left.size === 0 && !matched.some(({ match }) => match.kind === "gone" || match.kind === "changed"),
  };
}
