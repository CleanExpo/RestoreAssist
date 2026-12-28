import type { ClientPrice } from "@/lib/portal/client-price";

/** RA-8455: the price beside the client's approve button, and in the dialog. */
export function ClientPriceSummary({
  price,
  answered = false,
  className = "",
}: {
  price: ClientPrice | null | undefined;
  /** The client has already decided, so there is nothing left to ask for. */
  answered?: boolean;
  className?: string;
}) {
  if (!price) {
    return (
      <p className={`text-sm ${className}`}>
        {answered
          ? "The price for this answer isn't shown here. Ask your restorer if you need it."
          : "No price is shown here yet, so it can't be approved. Ask your restorer for it."}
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
