import { prisma } from "@/lib/prisma";

export interface ThereBefore {
  /** The invoice's id in this company's books, when it is known. */
  externalInvoiceId: string | null;
  /** The number it was given there: the system may number it its own way. */
  externalNumber: string | null;
  /** A try that gave no id may still have made one. */
  mayBeThere: boolean;
}

const text = (value: unknown) => (typeof value === "string" && value ? value : null);

/**
 * What is known of an invoice in one company's books. A business can move to
 * another system and come back, or connect another company in the same one: an
 * id belongs only to the company that gave it. Older entries don't name the
 * company, so an id from one is checked there before anything is changed.
 */
export async function thereBefore(
  invoice: {
    id: string;
    externalInvoiceId: string | null;
    externalSyncProvider: string | null;
    externalSyncStatus: string | null;
  },
  PROVIDER: string,
  company: string | null,
): Promise<ThereBefore> {
  const entries = await prisma.invoiceAuditLog.findMany({
    where: {
      invoiceId: invoice.id,
      action: { in: ["sync_initiated", "sync_completed", "sync_failed"] },
      // By system, so a long history of another one can't hide this one's.
      OR: [PROVIDER, PROVIDER.toLowerCase()].map((provider) => ({
        metadata: { path: ["provider"], equals: provider },
      })),
    },
    select: { metadata: true },
    orderBy: { createdAt: "desc" },
    take: 500,
  });
  const tries = entries.map(({ metadata }) => {
    const entry = (metadata ?? {}) as Record<string, unknown>;
    return {
      company: text(entry.company),
      id: text(entry.externalInvoiceId),
      number: text(entry.invoiceNumber),
    };
  });
  const here = tries.filter((entry) => !entry.company || entry.company === company);

  const linked =
    !invoice.externalSyncProvider || invoice.externalSyncProvider.toUpperCase() === PROVIDER
      ? invoice.externalInvoiceId
      : null;
  const elsewhere =
    linked !== null &&
    tries.some((entry) => entry.id === linked && entry.company && entry.company !== company) &&
    !here.some((entry) => entry.id === linked && entry.company);
  const externalInvoiceId =
    linked && !elsewhere ? linked : (here.find((entry) => entry.id)?.id ?? null);

  return {
    externalInvoiceId,
    externalNumber:
      here.find((entry) => entry.id === externalInvoiceId && entry.number)?.number ?? null,
    mayBeThere:
      !externalInvoiceId &&
      (here.length > 0 ||
        (tries.length === 0 &&
          invoice.externalSyncStatus != null &&
          (!invoice.externalSyncProvider ||
            invoice.externalSyncProvider.toUpperCase() === PROVIDER))),
  };
}
