/** A customer as an invoice form shows them. */
export interface FormCustomer {
  name: string;
  email: string;
  phone: string;
  address: string;
  abn: string;
}

const plain = (text: string) => text.trim().toLowerCase();

/**
 * What to keep when the form was filled in for one customer and now names
 * another, or null while it is still the same one. As the server has it, the
 * name and the email both changing makes another customer; one alone is a
 * correction. Whatever still reads as the former customer's is not kept.
 */
export function forAnotherCustomer(
  former: FormCustomer | null,
  now: FormCustomer,
): Pick<FormCustomer, "phone" | "address" | "abn"> | null {
  if (!former || !now.name.trim() || !now.email.trim()) return null;
  if (plain(former.name) === plain(now.name) || plain(former.email) === plain(now.email)) return null;
  const own = (field: "phone" | "address" | "abn") =>
    plain(now[field]) === plain(former[field]) ? "" : now[field];
  return { phone: own("phone"), address: own("address"), abn: own("abn") };
}

export const ANOTHER_CUSTOMER =
  "This invoice is now for another customer, so the last one's phone, address and ABN were taken off it. Check the details.";
