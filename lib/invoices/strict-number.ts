/**
 * A number, or text that is nothing but a number. Anything else is NaN, so
 * `true`, `[100]`, "2hours" and "" never become an amount. So is one with more
 * digits than a number can hold, which would be saved as a different one.
 */
export function strictNumber(value: unknown): number {
  if (typeof value === "number") return Math.abs(value) <= Number.MAX_SAFE_INTEGER ? value : NaN;
  if (typeof value !== "string" || !/^\s*-?(\d+(\.\d*)?|\.\d+)\s*$/.test(value)) return NaN;
  // Fifteen digits are always kept exactly, leading and trailing zeros aside.
  const [whole, decimals = ""] = value.trim().replace("-", "").split(".");
  const digits = (whole + decimals.replace(/0+$/, "")).replace(/^0+/, "");
  const number = Number(value);
  return digits.length <= 15 && Number.isFinite(number) ? number : NaN;
}
