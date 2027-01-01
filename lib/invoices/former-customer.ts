/** Who an invoice is for, as an invoice form has it. */
export interface CustomerFields {
  name: string;
  email: string;
  phone: string;
  address: string;
  abn: string;
}

const DETAILS = ["name", "phone", "address", "abn"] as const;
const LABELS = { name: "name", phone: "phone", address: "address", abn: "ABN" };

const plain = (text: string) => text.trim().toLowerCase();

/**
 * The same detail, however it is written: capitals, spaces and punctuation say
 * nothing about whose it is.
 */
export function sameDetail(a: string | null | undefined, b: string | null | undefined): boolean {
  const bare = (text: string | null | undefined) => {
    const whole = (text ?? "").normalize("NFKC").trim().toLowerCase();
    return whole.replace(/[^\p{L}\p{N}]/gu, "") || whole;
  };
  return bare(a) === bare(b);
}

/** The invoice goes to another address than the one the details were for. */
export function goesElsewhere(former: CustomerFields, now: CustomerFields): boolean {
  return plain(former.email) !== plain(now.email);
}

/** What is still on the form from the customer it was for before. */
export function carriedOver(former: CustomerFields, now: CustomerFields) {
  return DETAILS.filter((field) => now[field].trim() && sameDetail(now[field], former[field]));
}

/** The form without them. What was typed for the new customer stays. */
export function withoutFormer(former: CustomerFields, now: CustomerFields): CustomerFields {
  const left = { ...now };
  for (const field of carriedOver(former, now)) left[field] = "";
  return left;
}

/** "phone, address and ABN", naming only those that are there. */
export function listDetails(fields: ReturnType<typeof carriedOver>): string {
  const names = fields.map((field) => LABELS[field]);
  return names.length > 1 ? `${names.slice(0, -1).join(", ")} and ${names.at(-1)}` : (names[0] ?? "");
}

export const ANOTHER_CUSTOMER =
  "The last customer's details were taken off this invoice. Enter this customer's.";

export const ANSWER_FIRST = "Say whether this is still the same customer first.";
