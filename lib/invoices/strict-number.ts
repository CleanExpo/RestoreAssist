/**
 * A number, or text that is nothing but a number. Anything else is NaN, so
 * `true`, `[100]`, "2hours" and "" never become an amount.
 */
export function strictNumber(value: unknown): number {
  if (typeof value === "number") return Number.isFinite(value) ? value : NaN;
  if (typeof value !== "string" || !/^\s*-?(\d+(\.\d*)?|\.\d+)\s*$/.test(value)) return NaN;
  // Enough digits in a row are more than a number can hold.
  const number = Number(value);
  return Number.isFinite(number) ? number : NaN;
}
