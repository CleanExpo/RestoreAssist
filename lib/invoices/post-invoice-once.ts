/** An invoice sent from this page and not yet clearly answered. */
export interface UnansweredInvoice {
  key: string;
  body: string;
}

export const CHECK_LAST_INVOICE =
  "Your last try may already have made an invoice. Look in your invoices for it, then try again if it is not there.";

/**
 * Sends a new invoice so that pressing the button again after a lost answer
 * gives back the first invoice, not a second one. Null means nothing was sent:
 * the details changed after a try that may have been saved, so the person
 * should look first. The next try goes out as a new invoice.
 */
export async function postInvoiceOnce(
  last: { current: UnansweredInvoice | null },
  payload: object,
): Promise<Response | null> {
  const body = JSON.stringify(payload);
  if (last.current && last.current.body !== body) {
    last.current = null;
    return null;
  }
  last.current ??= { key: `new-invoice:${crypto.randomUUID()}`, body };
  const response = await fetch("/api/invoices", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "Idempotency-Key": last.current.key,
    },
    body,
  });
  // Made, or refused for what it says. Any other answer, such as being signed
  // out, says nothing about an earlier try.
  if (response.ok || response.status === 400 || response.status === 404) {
    last.current = null;
  }
  return response;
}
