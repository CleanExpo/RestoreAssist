/**
 * A number, or text that is nothing but a number. Anything else is NaN, so
 * `true`, `[100]`, "2hours" and "" never become an amount.
 */
export function strictNumber(value: unknown): number {
  if (typeof value === "number") return Number.isFinite(value) ? value : NaN;
  return typeof value === "string" && /^\s*-?(\d+(\.\d*)?|\.\d+)\s*$/.test(value)
    ? Number(value)
    : NaN;
}
