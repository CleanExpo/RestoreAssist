/**
 * RA-8455 — the work in a saved scope, in words the client can read.
 *
 * This is what a client is shown before they approve a scope, so it says what
 * will be done and never what it costs. Rates stay with the office. Something
 * saved that can't be put into words is never left out quietly: `complete` is
 * false, and the scope can't be put to the client until the office fixes it.
 */
import type { Scope } from "@prisma/client";

type SavedWork = Pick<
  Scope,
  | "scopeType"
  | "labourParameters"
  | "equipmentParameters"
  | "chemicalApplication"
  | "totalDuration"
>;

const LOSS: Record<string, string> = {
  WATER: "Water damage",
  FIRE: "Fire damage",
  MOULD: "Mould",
  MULTI_LOSS: "More than one type of damage",
};

/** The office's short names, written out. */
const PLAIN_NAME: Record<string, string> = {
  "Lead Tech": "Lead technician",
  AFD: "Air filtration device",
  "Odor Control": "Odour control",
  "Mould Remediation": "Mould treatment",
};

const CONDITIONS: [key: string, words: string][] = [
  ["afterHours", "after hours"],
  ["weekend", "on a weekend"],
  ["confinedSpace", "in a confined space"],
  ["ppe", "in protective equipment"],
  ["heatStress", "in high heat"],
];

type Entry = Record<string, unknown>;

/** The entries under `key`, or null when what is saved can't be read. */
function entries(raw: string | null, key: string): { list: Entry[]; root: Entry } | null {
  if (!raw) return { list: [], root: {} };
  try {
    const root = JSON.parse(raw) as Entry | null;
    if (typeof root !== "object" || root === null) return null;
    const list = root[key] ?? [];
    if (!Array.isArray(list)) return null;
    return list.every((e) => typeof e === "object" && e !== null)
      ? { list: list as Entry[], root }
      : null;
  } catch {
    return null;
  }
}

const count = (n: number, one: string) =>
  `${Number(n.toFixed(2)).toLocaleString("en-AU")} ${one}${n === 1 ? "" : "s"}`;

export function scopeWork(scope: SavedWork): { lines: string[]; complete: boolean } {
  const lines: string[] = [];
  let complete = true;

  /** One line for each entry that has any of the work in it. */
  const describe = (
    list: Entry[],
    nameKey: string,
    amountKeys: string[],
    words: (name: string, amounts: number[], entry: Entry) => string,
  ) => {
    for (const entry of list) {
      const amounts = amountKeys.map((k) => Number(entry[k] ?? 0));
      const name = entry[nameKey];
      if (amounts.some((n) => !Number.isFinite(n) || n < 0)) {
        complete = false;
      } else if (amounts.some((n) => n === 0)) {
        // None of this, or not filled in. The page starts every role at 0 hours.
        if (amounts.some((n) => n > 0)) complete = false;
      } else if (typeof name !== "string" || !name.trim()) {
        complete = false;
      } else {
        lines.push(words(PLAIN_NAME[name] ?? name.trim(), amounts, entry));
      }
    }
  };

  const labour = entries(scope.labourParameters, "roles");
  const equipment = entries(scope.equipmentParameters, "equipment");
  const treatment = entries(scope.chemicalApplication, "chemicals");
  if (!labour || !equipment || !treatment) complete = false;

  describe(labour?.list ?? [], "role", ["hours"], (name, [hours], entry) =>
    `${name}: ${count(hours, "hour")}${entry.afterHours ? ", after hours" : ""}`,
  );
  const modifiers = (labour?.root.modifiers ?? {}) as Entry;
  const conditions = CONDITIONS.filter(([key]) => modifiers[key] === true).map(([, w]) => w);
  if (lines.length > 0 && conditions.length > 0) {
    lines.push(`Some of this work is done ${conditions.join(", ")}`);
  }
  describe(equipment?.list ?? [], "type", ["quantity", "duration"], (name, [qty, days]) =>
    `${name}: ${qty.toLocaleString("en-AU")} for ${count(days, "day")}`,
  );
  describe(treatment?.list ?? [], "type", ["area"], (name, [area]) =>
    `${name}: ${area.toLocaleString("en-AU")} m²`,
  );

  if (lines.length === 0) return { lines, complete: false };
  if (scope.totalDuration && scope.totalDuration > 0) {
    lines.push(`Expected time: ${count(scope.totalDuration, "day")}`);
  }
  lines.unshift(`Type of damage: ${LOSS[scope.scopeType] ?? scope.scopeType}`);
  return { lines, complete };
}
