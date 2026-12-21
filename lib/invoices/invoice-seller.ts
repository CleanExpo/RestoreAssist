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
import { isValidAbn, normaliseAbn } from "@/lib/abn/checksum";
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
  role: WORKSPACE_OWNER_SELECT.role,
  // RA-7649: the organisation's own ABN and country (Settings > Organisation)
  // alongside the owner's business details.
  organization: {
    select: {
      abn: true,
      country: true,
      ...WORKSPACE_OWNER_SELECT.organization.select,
    },
  },
} as const;

type WorkspaceAuthor = Parameters<typeof workspaceBusiness>[0];

type InvoiceAuthor = WorkspaceAuthor & {
  name?: string | null;
  email?: string | null;
  organization?:
    | (NonNullable<WorkspaceAuthor["organization"]> & {
        abn?: string | null;
        country?: string | null;
      })
    | null;
};

/** "51824753556" -> "51 824 753 556", the way the ATO prints an ABN. */
function formatAbn(digits: string): string {
  return `${digits.slice(0, 2)} ${digits.slice(2, 5)} ${digits.slice(5, 8)} ${digits.slice(8)}`;
}

/**
 * The ABN a tax invoice shows. Settings > Organisation saves the business's
 * ABN on the Organization; older accounts only have it in the owner's
 * Business details. The organisation's wins when it is a well-formed ABN.
 */
function sellerAbn(author: InvoiceAuthor, fallback: string | null): string | null {
  const orgAbn = normaliseAbn(author.organization?.abn ?? null);
  return orgAbn ? formatAbn(orgAbn) : fallback;
}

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
    businessABN: sellerAbn(author, business.businessABN ?? null),
    businessPhone: business.businessPhone ?? null,
    businessEmail: business.businessEmail || author.email || null,
  };
}

/**
 * RA-7649: an Australian business may not send a tax invoice without a valid
 * ABN. Australian means the organisation's country is AU, or, for an account
 * with no organisation, that the invoice is in AUD. NZ businesses are never
 * blocked.
 */
export function missingRequiredAbn(author: InvoiceAuthor, invoiceCurrency: string): boolean {
  const country = author.organization?.country;
  const australian = country ? country === "AU" : invoiceCurrency === "AUD";
  return australian && !isValidAbn(invoiceSeller(author).businessABN);
}

