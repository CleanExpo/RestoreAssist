"use client";

import { listDetails, type carriedOver } from "@/lib/invoices/former-customer";

/** Asked when the email changed: whose details are on the form? */
export function SameCustomerQuestion({
  email,
  carried,
  linked,
  onSame,
  onAnother,
}: {
  email: string;
  carried: ReturnType<typeof carriedOver>;
  linked: boolean;
  onSame: () => void;
  onAnother: () => void;
}) {
  const button =
    "rounded-lg border border-slate-300 px-3 py-2 text-sm text-slate-900 hover:bg-slate-50 dark:border-slate-600 dark:text-white dark:hover:bg-slate-700";
  return (
    <div
      role="alert"
      className="mt-4 rounded-lg border border-amber-400 bg-amber-50 p-4 text-sm text-slate-900 dark:bg-amber-950 dark:text-white"
    >
      <p>
        The email changed to {email}. Is this still the same customer?
        {carried.length > 0 &&
          ` Their ${listDetails(carried)} ${carried.length > 1 ? "are" : "is"} on this invoice.`}
        {linked && " The invoice is linked to their client record."}
      </p>
      <div className="mt-3 flex flex-wrap gap-3">
        <button type="button" className={button} onClick={onSame}>
          Same customer, keep their details
        </button>
        <button type="button" className={button} onClick={onAnother}>
          Another customer, take them off
        </button>
      </div>
    </div>
  );
}
