/**
 * Days to pay, by client and by client type.
 *
 * Who pays you, and how fast: each client the restorer bills (a homeowner, a
 * commercial client, or an insurer they have an agreement with) and each
 * client type, with average and median days to pay, what is still owed, what
 * is overdue and how late the oldest overdue amount is. It is the restorer's
 * own view of their own debtors, for chasing, pricing and setting terms.
 *
 * Pure: the route reads the invoices, this groups them. Money stays in cents.
 */
import { CLIENT_TYPES, type ClientType } from "./payment-terms";

const DAY_MS = 86_400_000;

/** Statuses whose balance is still owed to the restorer. */
const OWED_STATUSES = new Set(["SENT", "VIEWED", "PARTIALLY_PAID", "OVERDUE"]);

export interface ClientInvoiceInput {
  status: string;
  invoiceDate: Date;
  sentDate: Date | null;
  dueDate: Date;
  paidDate: Date | null;
  amountDue: number; // cents
  clientId: string | null;
  clientName: string | null;
  clientCompany: string | null;
  clientNameSnapshot: string | null;
  clientType: string | null;
}

export type ClientTypeKey = ClientType | "UNSET";

export interface PayStats {
  paidInvoices: number;
  averageDaysToPay: number | null;
  medianDaysToPay: number | null;
  outstandingCents: number;
  overdueCents: number;
  openInvoices: number;
  oldestOverdueDays: number | null;
}

export interface ClientPayRow extends PayStats {
  clientId: string | null;
  client: string;
  clientType: ClientTypeKey;
}

export interface ClientTypePayRow extends PayStats {
  clientType: ClientTypeKey;
  clients: number;
}

const UNNAMED = "Unnamed client";

/** The name the restorer billed: company, then person, then the name frozen on the invoice. */
export function clientLabel(inv: ClientInvoiceInput): string {
  const pick = [inv.clientCompany, inv.clientName, inv.clientNameSnapshot]
    .map((v) => (v ?? "").trim())
    .find((v) => v.length > 0);
  return pick ?? UNNAMED;
}

function typeKey(t: string | null): ClientTypeKey {
  return (CLIENT_TYPES as readonly string[]).includes(t ?? "")
    ? (t as ClientType)
    : "UNSET";
}

/** Whole days from when the client received the invoice to when it was paid. */
export function daysToPay(inv: ClientInvoiceInput): number | null {
  if (inv.status !== "PAID" || !inv.paidDate) return null;
  const start = inv.sentDate ?? inv.invoiceDate;
  return Math.max(0, Math.round((inv.paidDate.getTime() - start.getTime()) / DAY_MS));
}

function median(sorted: number[]): number | null {
  if (sorted.length === 0) return null;
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1
    ? sorted[mid]
    : Math.round((sorted[mid - 1] + sorted[mid]) / 2);
}

interface Acc {
  days: number[];
  out: number;
  overdue: number;
  open: number;
  oldest: number | null;
}

const newAcc = (): Acc => ({ days: [], out: 0, overdue: 0, open: 0, oldest: null });

function add(acc: Acc, inv: ClientInvoiceInput, now: Date) {
  const d = daysToPay(inv);
  if (d !== null) acc.days.push(d);
  if (OWED_STATUSES.has(inv.status) && inv.amountDue > 0) {
    acc.out += inv.amountDue;
    acc.open += 1;
    if (inv.dueDate.getTime() < now.getTime()) {
      acc.overdue += inv.amountDue;
      const late = Math.floor((now.getTime() - inv.dueDate.getTime()) / DAY_MS);
      acc.oldest = acc.oldest === null ? late : Math.max(acc.oldest, late);
    }
  }
}

function stats(acc: Acc): PayStats {
  const sorted = [...acc.days].sort((a, b) => a - b);
  return {
    paidInvoices: sorted.length,
    averageDaysToPay:
      sorted.length === 0
        ? null
        : Math.round(sorted.reduce((s, n) => s + n, 0) / sorted.length),
    medianDaysToPay: median(sorted),
    outstandingCents: acc.out,
    overdueCents: acc.overdue,
    openInvoices: acc.open,
    oldestOverdueDays: acc.oldest,
  };
}

const byOwedThenSlowest = (a: PayStats, b: PayStats) =>
  b.outstandingCents - a.outstandingCents ||
  (b.averageDaysToPay ?? -1) - (a.averageDaysToPay ?? -1);

export function daysToPayByClient(
  invoices: ClientInvoiceInput[],
  now: Date = new Date(),
): { clients: ClientPayRow[]; clientTypes: ClientTypePayRow[] } {
  const perClient = new Map<
    string,
    { acc: Acc; clientId: string | null; client: string; clientType: ClientTypeKey }
  >();
  const perType = new Map<ClientTypeKey, { acc: Acc; ids: Set<string> }>();

  for (const inv of invoices) {
    const label = clientLabel(inv);
    // A client record is one client even if renamed; an invoice without one
    // groups by the name it was billed to.
    const key = inv.clientId ? `id:${inv.clientId}` : `name:${label}`;
    const type = typeKey(inv.clientType);
    let c = perClient.get(key);
    if (!c) {
      c = { acc: newAcc(), clientId: inv.clientId, client: label, clientType: type };
      perClient.set(key, c);
    }
    add(c.acc, inv, now);

    let t = perType.get(type);
    if (!t) {
      t = { acc: newAcc(), ids: new Set() };
      perType.set(type, t);
    }
    t.ids.add(key);
    add(t.acc, inv, now);
  }

  const clients: ClientPayRow[] = [...perClient.values()].map((c) => ({
    clientId: c.clientId,
    client: c.client,
    clientType: c.clientType,
    ...stats(c.acc),
  }));
  const clientTypes: ClientTypePayRow[] = [...perType.entries()].map(([clientType, t]) => ({
    clientType,
    clients: t.ids.size,
    ...stats(t.acc),
  }));
  clients.sort(byOwedThenSlowest);
  clientTypes.sort(byOwedThenSlowest);
  return { clients, clientTypes };
}
