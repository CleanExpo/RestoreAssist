/**
 * The business an invoice was issued by, for its heading and its days.
 *
 * It is the one its author worked for when it was made. Someone who has since
 * moved to another business doesn't take their old invoices with them, and the
 * customer's link must not start to show the new one.
 */
import { getMembershipStart } from "@/lib/organization-credits";
import {
  INVOICE_SELLER_USER_SELECT,
  invoiceSeller,
  type InvoiceSeller,
} from "@/lib/invoices/invoice-seller";
import { businessTimeZone } from "@/lib/locale/zoned-day";
import { prisma } from "@/lib/prisma";

const AUTHOR_SELECT = {
  ...INVOICE_SELLER_USER_SELECT,
  email: true,
  organizationId: true,
  organizationLeftAt: true,
  organizationLeftId: true,
  organization: {
    select: {
      ...INVOICE_SELLER_USER_SELECT.organization.select,
      ownerId: true,
      country: true,
      timezone: true,
    },
  },
} as const;

export interface InvoiceIssuer {
  seller: InvoiceSeller;
  timeZone: string;
}

export async function invoiceIssuer(invoice: {
  userId: string;
  createdAt: Date;
}): Promise<InvoiceIssuer | null> {
  const author = await prisma.user.findUnique({
    where: { id: invoice.userId },
    select: AUTHOR_SELECT,
  });
  if (!author) return null;
  const of = (organization: typeof author.organization, role = author.role) => ({
    seller: invoiceSeller({ ...author, role, organization }),
    timeZone: businessTimeZone(organization),
  });

  const { organization, organizationId, organizationLeftId: leftId, organizationLeftAt: leftAt } = author;
  /** When they last joined it, if that is on record. */
  const joined = (id: string) => getMembershipStart(invoice.userId, author.email, id);

  if (leftId && leftAt && leftId !== organizationId && invoice.createdAt < leftAt) {
    const start = await joined(leftId);
    const left = start && start <= invoice.createdAt
      ? await prisma.organization.findUnique({
          where: { id: leftId },
          select: AUTHOR_SELECT.organization.select,
        })
      : null;
    // Whatever they are where they work now, they were on that one's staff.
    if (left) return of(left, "USER");
  }
  if (organization && organizationId && organization.ownerId !== invoice.userId) {
    const start = await joined(organizationId);
    // Made before they joined, so this business didn't issue it. With no record
    // of when they joined, it is taken to be theirs, as it always was.
    if (start && start > invoice.createdAt) return of(null);
  }
  return of(organization);
}
