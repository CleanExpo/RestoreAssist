/** Who an invoice form was filled in for, when it was filled in for somebody. */
export interface FormCustomer {
  name: string;
  email: string;
}

const plain = (text: string) => text.trim().toLowerCase();

/**
 * Is the form still for the customer it was filled in for? As the server has it,
 * the name and the email both changing makes another one. The email alone may be
 * a correction or somebody else of the same name, and the invoice would be sent
 * there with the phone, address and ABN on it, so the person is asked. Another
 * name at the same email goes to the same place.
 */
export function customerChange(
  former: FormCustomer | null,
  now: FormCustomer,
): "same" | "another" | "ask" {
  if (!former || !now.name.trim() || !now.email.trim()) return "same";
  if (plain(former.email) === plain(now.email)) return "same";
  return plain(former.name) === plain(now.name) ? "ask" : "another";
}

export const ANOTHER_CUSTOMER =
  "This invoice is now for another customer, so the phone, address and ABN were taken off it. Enter this customer's.";
