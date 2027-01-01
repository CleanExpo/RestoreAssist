/**
 * How often a plan is billed, going by the start of the name it was given:
 * "Monthly Plan - 50 Reports" is monthly, and "Yearly Plan - 70 Reports/Month"
 * is yearly. "Base" is what Stripe calls the monthly price, and was kept as the
 * plan's name for a time. Null for a plan that is neither, such as Lifetime.
 */
export function billingInterval(plan: string | null): "month" | "year" | null {
  const name = (plan ?? "").trim();
  if (/^(yearly|annual)/i.test(name)) return "year";
  return /^(monthly|base$)/i.test(name) ? "month" : null;
}
