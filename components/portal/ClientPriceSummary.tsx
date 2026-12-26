import type { ClientPrice } from "@/lib/portal/client-price";

/** RA-8455: the price beside the client's approve button, and in the dialog. */
export function ClientPriceSummary({
  price,
  className = "",
}: {
  price: ClientPrice | null | undefined;
  className?: string;
}) {
  if (!price) {
    return (
      <p className={`text-sm ${className}`}>
        No price is shown here yet. Ask your restorer for it before approving.
      </p>
    );
  }
  return (
    <p className={`flex flex-wrap items-baseline gap-x-2 ${className}`}>
      <span className="text-sm">Total including GST</span>
      <span className="text-xl font-bold">{price.totalText}</span>
    </p>
  );
}
