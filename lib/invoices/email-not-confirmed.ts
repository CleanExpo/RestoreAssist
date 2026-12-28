export const EMAIL_NOT_CONFIRMED =
  "We could not confirm that this invoice's email reached your customer. Ask them before you send it again.";

/** True when the last email sent has no receipt from the email service. */
export function lastEmailUnconfirmed(invoice: {
  status: string;
  emails?: { emailType: string; sentAt: string | Date; resendEmailId: string | null }[];
}): boolean {
  // Once it is viewed or paid, it arrived.
  if (invoice.status !== "SENT") return false;
  const last = (invoice.emails ?? [])
    .filter(({ emailType }) => emailType === "SENT")
    .sort((a, b) => new Date(b.sentAt).getTime() - new Date(a.sentAt).getTime())[0];
  return last !== undefined && !last.resendEmailId;
}
