"use client";

/** Asked when only the email changed: whose phone, address and ABN are on the form? */
export function SameCustomerQuestion({
  email,
  onSame,
  onAnother,
}: {
  email: string;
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
        The email changed to {email}. Is this still the same customer? Their phone, address and ABN are on this invoice.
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
