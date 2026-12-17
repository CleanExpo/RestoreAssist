/**
 * Days to pay, by payer.
 *
 * Who pays you, and how fast. Payment delays of 60 to 90 days are common for
 * restorers working on insurance jobs, so the owner needs to see which payers
 * are slow, how much each one owes, and how long the oldest overdue amount has
 * been waiting. That is the restorer's leverage when they chase, price or
 * decide whose work to take.
 *
 * Pure: the route reads the invoices, this groups them. Money stays in cents.
 */

const DAY_MS = 86_400_000;

/** Statuses whose balance is still owed to the restorer. */
const OWED_STATUSES = new Set(["SENT", "VIEWED", "PARTIALLY_PAID", "OVERDUE"]);

export interface PayerInvoiceInput {
  status: string;
  invoiceDate: Date;
  sentDate: Date | null;
  dueDate: Date;
  paidDate: Date | null;
  amountDue: number; // cents
  clientCompany: string | null;
  clientName: string | null;
  clientNameSnapshot: string | null;
  /** The insurer named on the job's report, when the job has one. */
  insurerName: string | null;
}

export interface PayerRow {
  payer: string;
  /** Insurers named on this payer's jobs, so a broker or panel shows its insurers. */
  insurers: string[];
  paidInvoices: number;
  averageDaysToPay: number | null;
  medianDaysToPay: number | null;
  outstandingCents: number;
  overdueCents: number;
  openInvoices: number;
  oldestOverdueDays: number | null;
}

const UNKNOWN_PAYER = "Unnamed payer";

/** The name the restorer billed. Company first, then person, then the frozen name on the invoice. */
export function payerLabel(inv: PayerInvoiceInput): string {
  const pick = [inv.clientCompany, inv.clientName, inv.clientNameSnapshot]
    .map((v) => (v ?? "").trim())
    .find((v) => v.length > 0);
  return pick ?? UNKNOWN_PAYER;
}

/** Whole days from when the payer received the invoice to when it was paid. */
export function daysToPay(inv: PayerInvoiceInput): number | null {
  if (inv.status !== "PAID" || !inv.paidDate) return null;
  const start = inv.sentDate ?? inv.invoiceDate;
  const days = Math.round((inv.paidDate.getTime() - start.getTime()) / DAY_MS);
  return Math.max(0, days);
}

function median(sorted: number[]): number | null {
  if (sorted.length === 0) return null;
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1
    ? sorted[mid]
    : Math.round((sorted[mid - 1] + sorted[mid]) / 2);
}

export function daysToPayByPayer(
  invoices: PayerInvoiceInput[],
  now: Date = new Date(),
): PayerRow[] {
  const groups = new Map<
    string,
    { days: number[]; insurers: Set<string>; out: number; overdue: number; open: number; oldest: number | null }
  >();

  for (const inv of invoices) {
    const key = payerLabel(inv);
    let g = groups.get(key);
    if (!g) {
      g = { days: [], insurers: new Set(), out: 0, overdue: 0, open: 0, oldest: null };
      groups.set(key, g);
    }
    const insurer = (inv.insurerName ?? "").trim();
    if (insurer && insurer !== key) g.insurers.add(insurer);

    const d = daysToPay(inv);
    if (d !== null) g.days.push(d);

    if (OWED_STATUSES.has(inv.status) && inv.amountDue > 0) {
      g.out += inv.amountDue;
      g.open += 1;
      if (inv.dueDate.getTime() < now.getTime()) {
        g.overdue += inv.amountDue;
        const late = Math.floor((now.getTime() - inv.dueDate.getTime()) / DAY_MS);
        g.oldest = g.oldest === null ? late : Math.max(g.oldest, late);
      }
    }
  }

  const rows: PayerRow[] = [];
  for (const [payer, g] of groups) {
    const sorted = [...g.days].sort((a, b) => a - b);
    rows.push({
      payer,
      insurers: [...g.insurers].sort(),
      paidInvoices: sorted.length,
      averageDaysToPay:
        sorted.length === 0
          ? null
          : Math.round(sorted.reduce((s, n) => s + n, 0) / sorted.length),
      medianDaysToPay: median(sorted),
      outstandingCents: g.out,
      overdueCents: g.overdue,
      openInvoices: g.open,
      oldestOverdueDays: g.oldest,
    });
  }
  // Most money owed first, then slowest payer.
  rows.sort(
    (a, b) =>
      b.outstandingCents - a.outstandingCents ||
      (b.averageDaysToPay ?? -1) - (a.averageDaysToPay ?? -1),
  );
  return rows;
}
