/** A customer as an invoice form shows them. */
export interface FormCustomer {
  name: string;
  email: string;
}

const plain = (text: string) => text.trim().toLowerCase();

/**
 * Was the form filled in for one customer, and does it now name another? As the
 * server has it, the name and the email both changing makes another customer;
 * one alone is a correction. The phone, address and ABN are the former one's
 * then, as they were or as they were corrected, and none of them is kept.
 */
export function isAnotherCustomer(
  former: FormCustomer | null,
  now: FormCustomer,
): boolean {
  if (!former || !now.name.trim() || !now.email.trim()) return false;
  return plain(former.name) !== plain(now.name) && plain(former.email) !== plain(now.email);
}

export const ANOTHER_CUSTOMER =
  "This invoice is now for another customer, so the phone, address and ABN were taken off it. Enter this customer's.";
