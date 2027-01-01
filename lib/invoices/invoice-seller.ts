/**
 * Whose legal identity heads an invoice: the BUSINESS, not the staff member
 * who raised it.
 *
 * A tax invoice must show the seller's identity and ABN (ATO, "Tax
 * invoices"). Invoices used to read the creating user's own row, so an
 * invoice raised by a manager or technician (job flow step 8: "the office"
 * is the owner OR a manager) came out with that person's name, a blank ABN,
 * or the literal "RestoreAssist" as the seller.
 *
 * This reuses the rule reports already follow (RA-7727,
 * `workspaceBusiness()`): the workspace owner's Business details, reached only
 * through the author's own organisation, falling back to the author's own
 * details when the owner has saved no business name. The last-resort name and
 * email fallbacks keep what invoices printed before, so nothing goes blank.
 */
import {
  WORKSPACE_OWNER_SELECT,
  workspaceBusiness,
} from "@/lib/reports/workspace-business";

/** Spread into an invoice's `user: { select }` to load what invoiceSeller() needs. */
export const INVOICE_SELLER_USER_SELECT = {
  name: true,
  email: true,
  businessName: true,
  businessAddress: true,
  businessLogo: true,
  businessABN: true,
  businessPhone: true,
  businessEmail: true,
  ...WORKSPACE_OWNER_SELECT,
} as const;

type InvoiceAuthor = Parameters<typeof workspaceBusiness>[0] & {
  name?: string | null;
  email?: string | null;
};

export interface InvoiceSeller {
  businessName: string;
  businessAddress: string | null;
  businessLogo: string | null;
  businessABN: string | null;
  businessPhone: string | null;
  businessEmail: string | null;
}

export function invoiceSeller(author: InvoiceAuthor): InvoiceSeller {
  const business = workspaceBusiness(author);
  return {
    businessName: business.businessName || author.name || "RestoreAssist",
    businessAddress: business.businessAddress ?? null,
    businessLogo: business.businessLogo ?? null,
    businessABN: business.businessABN ?? null,
    businessPhone: business.businessPhone ?? null,
    businessEmail: business.businessEmail || author.email || null,
  };
}
