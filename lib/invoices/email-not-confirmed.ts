export const EMAIL_NOT_CONFIRMED =
  "We could not confirm that this invoice's email reached your customer. Ask them before you send it again.";

/** Settled, or not with the customer: there is no email left to chase. */
const NOTHING_TO_CHASE = ["DRAFT", "PAID", "CANCELLED", "REFUNDED", "WRITTEN_OFF"];

/**
 * True when the last email sent has no receipt from the email service and
 * nothing since shows that it arrived. A payment doesn't: it can be recorded
 * by hand. A view does, when it came after that email.
 */
export function lastEmailUnconfirmed(invoice: {
  status: string;
  viewedDate?: string | Date | null;
  emails?: { emailType: string; sentAt: string | Date; resendEmailId: string | null }[];
}): boolean {
  if (NOTHING_TO_CHASE.includes(invoice.status)) return false;
  const at = (value: string | Date) => new Date(value).getTime();
  const last = (invoice.emails ?? [])
    .filter(({ emailType }) => emailType === "SENT")
    .sort((a, b) => at(b.sentAt) - at(a.sentAt))[0];
  if (!last || last.resendEmailId) return false;
  return !(invoice.viewedDate && at(invoice.viewedDate) >= at(last.sentAt));
}
