/**
 * Whether a saved estimate still prices the scope as it is selected now.
 *
 * The estimate is a copy made when it was generated. Selecting, deselecting or
 * changing an item afterwards doesn't touch it, so anything that prints the two
 * together has to compare them first.
 */
import { defaultDescription, NO_RATE_PREFIX, plainUnit } from "@/lib/estimate-lines";
import { contingencyPercentageFor, hasRateFor, quantityPriced } from "@/lib/nir-cost-estimation";

export interface PricedLine {
  scopeItemId: string | null;
  description: string;
  quantity: number;
  unit: string;
  subtotal: number;
  contingency: number | null;
  /** "SPM" marks the project manager's charge, which is for the whole job. */
  lineKind?: string | null;
  createdAt: Date;
}

export interface SelectedItem {
  id: string;
  itemType: string;
  description: string;
  quantity: number | null;
  unit: string | null;
  /** Names the water category, which sets the contingency. */
  justification?: string | null;
  updatedAt: Date;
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

const note = `${NO_RATE_PREFIX}: `;

/** A line's words, without the note that its item had no rate. */
function lineWords(line: PricedLine): string {
  return plain(line.description.startsWith(note) ? line.description.slice(note.length) : line.description);
}

/**
 * Whether the estimate would still give this item the line's amount. An item
 * with no quantity is priced at its type's usual one, and its unit is not used
 * for the price. Either only counts as agreeing when the item hasn't been
 * changed since the line was made: until then, the estimate had seen it so.
 * A price for something there is no rate for, such as five hours charged as
 * five days before that was refused, doesn't agree however old it is.
 */
const sameAmount = (line: PricedLine, item: SelectedItem) =>
  quantityPriced(item) === line.quantity &&
  hasRateFor(item) !== line.description.startsWith(note) &&
  (item.updatedAt <= line.createdAt ||
    (item.quantity != null && !!item.unit && plainUnit(item.unit) === plainUnit(line.unit)));

/** The percentage a contingency line says it was worked out at, if it says one. */
const percentageOn = (line: PricedLine) => /\((\d+(?:\.\d+)?)%\)\s*$/.exec(line.description)?.[1];

const isJobCharge = (line: PricedLine) =>
  !line.scopeItemId &&
  (line.lineKind === "SPM" || ((line.contingency ?? 0) > 0 && line.subtotal === 0));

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
    if (isJobCharge(line)) {
      // The contingency follows from the whole scope, such as its water
      // category, so it can go out of date while every other line stands.
      const percentage = line.lineKind === "SPM" ? undefined : percentageOn(line);
      const same = percentage === undefined || Number(percentage) === contingencyPercentageFor(items);
      // One of each is a charge for the job. Another of the same is charged twice.
      const repeated = [...matches].some(
        ([other, { kind }]) => kind === "job" && other.lineKind === line.lineKind && other.description === line.description,
      );
      matches.set(line, { kind: repeated ? "gone" : same ? "job" : "changed" });
    }
    if (!line.scopeItemId) continue;
    const item = items.find((i) => i.id === line.scopeItemId);
    if (!item || !left.delete(item)) matches.set(line, { kind: "gone" });
    else {
      const same = wordsOf(item) === lineWords(line) && sameAmount(line, item);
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
      const item = candidates.find((i) => left.has(i) && sameAmount(line, i)) ??
        candidates.find((i) => left.has(i));
      if (!item) {
        matches.set(line, { kind: "gone" });
        continue;
      }
      left.delete(item);
      // Words alone don't say which kind of work was priced: an item changed
      // since may have been another machine then.
      if (item.updatedAt > line.createdAt || !sameAmount(line, item)) matches.set(line, { kind: "changed", ...(sure && { item }) });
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
