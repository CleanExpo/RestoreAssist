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
 * nothing about whose it is. Between two figures of a name or an address they
 * do: 1/23 Main St isn't 123 Main St.
 */
export function sameDetail(
  field: (typeof DETAILS)[number],
  a: string | null | undefined,
  b: string | null | undefined,
): boolean {
  const bare = (text: string | null | undefined) => {
    const whole = (text ?? "").normalize("NFKC").trim().toLowerCase();
    if (field === "phone") return sameNumber(whole);
    const apart = field === "abn" ? whole : whole.replace(/(?<=\p{N})[^\p{L}\p{N}]+(?=\p{N})/gu, "\0");
    return apart.replace(/[^\p{L}\p{N}\0]/gu, "") || whole;
  };
  return bare(a) === bare(b);
}

/** +61 412 345 678 and 0412 345 678 are one phone, and so in New Zealand. */
function sameNumber(phone: string): string {
  const bare = phone.replace(/[^\p{L}\p{N}]/gu, "");
  const abroad = /^(?:00|0011)?6[14]0?([2-9]\d{6,})$/.exec(bare);
  return (abroad ? `0${abroad[1]}` : bare) || phone;
}

/** The invoice goes to another address than the one the details were for. */
export function goesElsewhere(former: CustomerFields, now: CustomerFields): boolean {
  return plain(former.email) !== plain(now.email);
}

/** What is still on the form from the customer it was for before. */
export function carriedOver(former: CustomerFields, now: CustomerFields) {
  return DETAILS.filter((field) => now[field].trim() && sameDetail(field, now[field], former[field]));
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
