/**
 * RA-8806 test helper: a small in-memory stand-in for the two Prisma
 * delegates the invoice guards read. It honours `where`, `orderBy`, `take`
 * and `distinct`, so a guard that filters by the wrong field, or that reads
 * one row where it must read all, gets a different answer here too.
 */

export interface FakeInvoice {
  id: string;
  userId: string;
  report: { userId: string };
  invoiceNumber: string;
  reportId: string;
  status: string;
  subtotalExGST: number;
  gstAmount: number;
  totalIncGST: number;
  amountDue: number;
  createdAt: Date;
}

let sequence = 0;

/** Build an invoice. Each call is one minute newer than the call before. */
export function invoice(overrides: Partial<FakeInvoice> = {}): FakeInvoice {
  sequence += 1;
  return {
    id: `inv_${sequence}`,
    userId: "u_owner",
    report: { userId: "u_owner" },
    invoiceNumber: `RA-2026-${String(sequence).padStart(4, "0")}`,
    reportId: "r_1",
    status: "PAID",
    subtotalExGST: 100000,
    gstAmount: 10000,
    totalIncGST: 110000,
    amountDue: 0,
    createdAt: new Date(Date.UTC(2026, 10, 1, 0, sequence)),
    ...overrides,
  };
}

interface FindManyArgs {
  where?: Record<string, unknown>;
  orderBy?: Record<string, "asc" | "desc">;
  take?: number;
  distinct?: string[];
}

function matches(row: Record<string, unknown>, where?: Record<string, unknown>) {
  if (!where) return true;
  return Object.entries(where).every(([field, want]): boolean => {
    if (field === "OR") return (want as Record<string, unknown>[]).some((part) => matches(row, part));
    const got = row[field];
    if (want && typeof want === "object" && "in" in (want as object)) {
      return ((want as { in: unknown[] }).in ?? []).includes(got);
    }
    return got === want;
  });
}

function query<T extends Record<string, unknown>>(rows: T[], args: FindManyArgs) {
  let out = rows.filter((row) => matches(row, args.where));
  const [field, direction] = Object.entries(args.orderBy ?? {})[0] ?? [];
  if (field) {
    out = [...out].sort((a, b) => {
      const left = (a[field] as Date).getTime();
      const right = (b[field] as Date).getTime();
      return direction === "desc" ? right - left : left - right;
    });
  }
  if (args.distinct?.length) {
    const seen = new Set<string>();
    out = out.filter((row) => {
      const key = args.distinct!.map((name) => String(row[name])).join("|");
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    });
  }
  return typeof args.take === "number" ? out.slice(0, args.take) : out;
}

export interface FakeDbOptions {
  invoices?: FakeInvoice[];
  /** Ids of invoices that have at least one InvoicePayment row. */
  paidRowsFor?: string[];
  unreconciledFor?: string[];
  /** Ids of invoices paid only through a share of a split payment. */
  sharesFor?: string[];
  pendingVariations?: number;
  openWhs?: number;
  /** Inspection linked to the report, found when the claim has no inspectionId. */
  reportInspectionId?: string | null;
  /** Drying goals of the inspection, newest first. */
  goalRecords?: { id: string; goalAchieved: boolean }[];
}

export function fakeDb(options: FakeDbOptions = {}) {
  const invoices = options.invoices ?? [];
  const payments = (options.paidRowsFor ?? []).map((invoiceId, index) => ({
    id: `pay_${index}`,
    invoiceId,
    reconciled: !options.unreconciledFor?.includes(invoiceId),
  }));
  const calls: { model: string; method: string; args: unknown }[] = [];
  const record = (model: string, method: string, args: unknown) =>
    calls.push({ model, method, args });

  return {
    calls,
    invoice: {
      findFirst: async (args: FindManyArgs = {}) => {
        record("invoice", "findFirst", args);
        return query(invoices as never[], { ...args, take: 1 })[0] ?? null;
      },
      findMany: async (args: FindManyArgs = {}) => {
        record("invoice", "findMany", args);
        return query(invoices as never[], args);
      },
    },
    invoicePayment: {
      findFirst: async (args: FindManyArgs = {}) =>
        query(payments, { ...args, take: 1 })[0] ?? null,
      count: async (args: FindManyArgs = {}) => {
        record("invoicePayment", "count", args);
        return query(payments as never[], args).length;
      },
      findMany: async (args: FindManyArgs = {}) => {
        record("invoicePayment", "findMany", args);
        return query(payments as never[], args);
      },
    },
    invoicePaymentAllocation: {
      findMany: async (args: FindManyArgs = {}) =>
        query((options.sharesFor ?? []).map((invoiceId) => ({ invoiceId })) as never[], args),
    },
    scopeVariation: {
      count: async () => options.pendingVariations ?? 0,
    },
    wHSIncident: {
      count: async () => options.openWhs ?? 0,
    },
    inspection: {
      findFirst: async () =>
        options.reportInspectionId ? { id: options.reportInspectionId } : null,
    },
    dryingGoalRecord: {
      findFirst: async () => (options.goalRecords ?? [])[0] ?? null,
    },
  };
}
