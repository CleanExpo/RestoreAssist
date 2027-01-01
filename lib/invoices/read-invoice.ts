/**
 * Reads what a caller sent for an invoice. Both writers (create and edit) use
 * this, so one cannot take what the other refuses.
 *
 * Nothing is guessed: "2hours" is not 2, `true` is not 1 and 30 February is
 * not 2 March. A value that cannot be read as it stands is refused, and the
 * answer says which one.
 */
import type { GstTreatment } from "@/lib/gst-rules";
import { gstCents, lineSubtotalCents } from "./calc";
import { ROUNDING_LINE_CATEGORY } from "./rounding-line";
import { strictNumber } from "./strict-number";
import { MAX_CENTS } from "./validate-adjustments";

/** The caller's input is wrong. The message is safe to show them. */
export class InvoiceInputError extends Error {
  constructor(
    message: string,
    readonly fields?: Record<string, string>,
  ) {
    super(message);
  }
}

const isBlank = (value: unknown) =>
  value === undefined || value === null || value === "";

/** Text, null, or undefined when it was not sent. */
export function readText(value: unknown, field: string): string | null | undefined {
  if (value === undefined || value === null || typeof value === "string") {
    return value;
  }
  throw new InvoiceInputError(`${field} must be text`, { [field]: "Must be text" });
}

/** An address an email can be sent to: one @, and a name with a dot after it. */
export function readEmail(value: string, field: string): string {
  const email = value.trim();
  const label = String.raw`[\p{L}\p{N}](?:[\p{L}\p{N}\p{M}-]*[\p{L}\p{N}\p{M}])?`;
  // The signs a mail system takes in a name that isn't quoted. A dot can't be at
  // either end of it, or next to another.
  const part = String.raw`[\p{L}\p{N}\p{M}!#$%&'*+/=?^_\x60{|}~-]+`;
  const name = `${part}(?:\\.${part})*`;
  if (new RegExp(`^${name}@${label}(?:\\.${label})+$`, "u").test(email) && fitsMail(email)) return email;
  throw new InvoiceInputError("Customer email must be an email address", {
    [field]: "Must be an email address",
  });
}

/** As long as a mail system allows, counted the way it is sent. */
function fitsMail(email: string): boolean {
  const at = email.lastIndexOf("@");
  const local = new TextEncoder().encode(email.slice(0, at)).length;
  let domain: string;
  try {
    domain = new URL(`http://${email.slice(at + 1)}`).hostname;
  } catch {
    return false;
  }
  return (
    local <= 64 &&
    domain.split(".").every((part) => part.length <= 63) &&
    local + 1 + domain.length <= 254
  );
}

/** An id, or null when the field was left blank. Undefined when it was not sent. */
export function readId(value: unknown, field: string): string | null | undefined {
  const id = readText(value, field);
  return id === undefined ? undefined : id?.trim() || null;
}

/** A day on the calendar, with or without a time. Undefined when left blank. */
export function readDate(value: unknown, field: string): Date | undefined {
  if (isBlank(value)) return undefined;
  const parts =
    // 24:00 would be the next day.
    typeof value === "string" ? /^(\d{4})-(\d{2})-(\d{2})(?:T(?!24).+)?$/.exec(value) : null;
  if (parts) {
    const [year, month, day] = parts.slice(1).map(Number);
    const onCalendar = new Date(Date.UTC(year, month - 1, day));
    const date = new Date(value as string);
    if (
      // A year typed short, such as 0026, is a slip.
      year >= 1900 &&
      onCalendar.getUTCMonth() === month - 1 &&
      onCalendar.getUTCDate() === day &&
      !Number.isNaN(date.getTime())
    ) {
      return date;
    }
  }
  throw new InvoiceInputError(`${field} must be a date, such as 2026-12-31`, {
    [field]: "Must be a date",
  });
}

/**
 * The day an invoice is dated or due, kept as its first moment in UTC. It is the
 * day that was written down: a time and a time zone after it don't move it.
 */
export function readDay(value: unknown, field: string): Date | undefined {
  return readDate(value, field) && new Date(`${(value as string).slice(0, 10)}T00:00:00Z`);
}

/** An invoice keeps the currency its business bills in. */
export function checkCurrency(value: unknown, currency: string): void {
  if (!isBlank(value) && value !== currency) {
    throw new InvoiceInputError(`This invoice is in ${currency}`, {
      currency: `Must be ${currency}`,
    });
  }
}

export interface ReadLine {
  /** The saved line this one changes, when the caller named one. */
  id: string | null;
  fields: {
    description: string;
    category: string | null | undefined;
    quantity: number;
    unitPrice: number;
    subtotal: number;
    gstRate: number;
    gstAmount: number;
    total: number;
    sortOrder: number;
    estimateLineItemId: string | null | undefined;
  };
}

export interface ReadLines {
  lines: ReadLine[];
  subtotalExGST: number;
  gstAmount: number;
}

interface LineRules {
  /**
   * What each Rounding line already on the invoice comes to, by its id. On an
   * ordinary invoice only such a line may be negative: nobody can add one, or
   * take more off with it than the invoice was generated with.
   */
  savedRounding?: ReadonlyMap<string, number>;
  /** A variation can take work off its original, so its lines may be negative. */
  isVariation?: boolean;
  /** The rate of a line that names none, when it isn't the business's own. */
  unnamedRate?: number;
}

export function readLines(
  value: unknown,
  treatment: GstTreatment,
  rules: LineRules = {},
): ReadLines {
  if (!Array.isArray(value) || !value.every((l) => l !== null && typeof l === "object" && !Array.isArray(l))) {
    throw new InvoiceInputError("lineItems must be a list of lines");
  }
  if (value.length === 0) {
    throw new InvoiceInputError("At least one line item is required");
  }
  const lines = value.map((item: Record<string, unknown>, index) =>
    readLine(item, index, treatment, rules),
  );
  const ids = lines.flatMap(({ id }) => (id === null ? [] : [id]));
  if (new Set(ids).size !== ids.length) {
    throw new InvoiceInputError("The same line was sent twice");
  }
  const sum = (of: "subtotal" | "gstAmount") =>
    lines.reduce((total, { fields }) => total + fields[of], 0);
  const subtotalExGST = sum("subtotal");
  // RA-7650: a negative Rounding line may never take the invoice below zero.
  if (subtotalExGST < 0 && !rules.isVariation) {
    throw new InvoiceInputError("Line items cannot total less than zero");
  }
  return { lines, subtotalExGST, gstAmount: sum("gstAmount") };
}

function readLine(
  item: Record<string, unknown>,
  index: number,
  treatment: GstTreatment,
  { savedRounding, isVariation = false, unnamedRate = treatment.ratePercent }: LineRules,
): ReadLine {
  const refuse = (field: string, problem: string): never => {
    throw new InvoiceInputError(`Line item ${index + 1}: ${field} ${problem}`, {
      [`lineItems.${index}.${field}`]: problem,
    });
  };
  const text = (field: string) => {
    const value = item[field];
    return value === undefined || value === null || typeof value === "string"
      ? value
      : refuse(field, "must be text");
  };

  const description = text("description");
  if (!description?.trim()) return refuse("description", "is required");
  const category = text("category");

  const quantity = strictNumber(item.quantity);
  // The invoice forms ask for the same.
  if (!(quantity > 0)) return refuse("quantity", "must be a number above 0");

  const unitPrice = strictNumber(item.unitPrice);
  const id = text("id") || null;
  // RA-7650: only the Rounding line of a generated invoice may be negative.
  const lowest =
    category === ROUNDING_LINE_CATEGORY && id !== null
      ? Math.min(0, savedRounding?.get(id) ?? 0)
      : 0;
  if (!Number.isInteger(unitPrice)) {
    return refuse("unitPrice", isVariation ? "must be an amount" : "must be an amount in whole cents, 0 or more");
  }
  if (!isVariation && unitPrice * quantity < lowest) {
    return refuse("unitPrice", "must be an amount in whole cents, 0 or more");
  }

  const unnamed = isBlank(item.gstRate);
  const gstRate = unnamed ? unnamedRate : strictNumber(item.gstRate);
  if (!unnamed && gstRate !== 0 && gstRate !== treatment.ratePercent) {
    return refuse("gstRate", `must be ${treatment.ratePercent}, or 0 for no GST`);
  }

  const subtotal = lineSubtotalCents(quantity, unitPrice);
  const gstAmount = gstCents(subtotal, gstRate);
  const total = subtotal + gstAmount;
  // Each is stored on its own, so a discount cannot make up for it.
  if (Math.abs(unitPrice) > MAX_CENTS || Math.abs(total) > MAX_CENTS) {
    return refuse("total", "is too large to save");
  }

  return {
    id,
    fields: {
      description,
      category,
      quantity,
      unitPrice,
      subtotal,
      gstRate,
      gstAmount,
      total,
      sortOrder: index,
      // Left blank, it names no line.
      estimateLineItemId: text("estimateLineItemId") === "" ? null : text("estimateLineItemId"),
    },
  };
}

/** The lines of an estimate, looked up by id. A prisma client or transaction. */
interface EstimateLines {
  estimateLineItem: {
    count(args: { where: { id: { in: string[] }; estimateId: string } }): Promise<number>;
  };
}

/**
 * A line may say it came from an estimate line only when that line is on the
 * invoice's own estimate.
 */
export async function checkEstimateLines(
  db: EstimateLines,
  ids: Array<string | null | undefined>,
  estimateId: string | null | undefined,
): Promise<void> {
  const named = [...new Set(ids.filter((id): id is string => !!id))];
  if (named.length === 0) return;
  const found = estimateId
    ? await db.estimateLineItem.count({ where: { id: { in: named }, estimateId } })
    : 0;
  if (found !== named.length) {
    throw new InvoiceInputError("A line names an estimate line that is not on this invoice's estimate", {
      lineItems: "estimateLineItemId must be on this invoice's estimate",
    });
  }
}

/** An invoice can't be due before its own date. Older ones were kept with a time. */
export function checkDueDate(invoiceDate: Date, dueDate: Date) {
  const day = (date: Date) => date.toISOString().slice(0, 10);
  if (day(dueDate) >= day(invoiceDate)) return;
  throw new InvoiceInputError("The due date is before the invoice date", {
    dueDate: "Must be the invoice date or later",
  });
}
