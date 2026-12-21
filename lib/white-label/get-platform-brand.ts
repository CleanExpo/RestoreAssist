/**
 * Database read for the white-label platform brand. Kept apart from the pure
 * resolver so PDF and page code can use the resolver without loading Prisma.
 */
import { prisma } from "@/lib/prisma";
import {
  brandedFromAddress,
  parseEmailFromAddress,
  resolvePlatformBrand,
  type PlatformBrand,
} from "./platform-brand";

export const PARTNER_BRAND_SELECT = {
  productName: true,
  logoUrl: true,
  primaryColor: true,
  supportEmail: true,
  senderName: true,
  assistantName: true,
} as const;

/**
 * Brand for one organisation. Reads ONLY that organisation's own link; a
 * missing organisation or failed read falls back to env/defaults rather than
 * to any other tenant's record.
 */
export async function getPlatformBrandForOrganization(
  organizationId: string | null | undefined,
): Promise<PlatformBrand> {
  if (!organizationId) return resolvePlatformBrand(null);
  try {
    const org = await prisma.organization.findUnique({
      where: { id: organizationId },
      select: { partnerBrand: { select: PARTNER_BRAND_SELECT } },
    });
    return resolvePlatformBrand(org?.partnerBrand ?? null);
  } catch {
    return resolvePlatformBrand(null);
  }
}


/**
 * Rebrand a platform "Name <email>" sender for one organisation. The address
 * itself never changes (it is the verified Mailtrap sender); only the display
 * name follows the organisation's platform brand.
 */
export async function brandedPlatformSender(
  platformFrom: string,
  organizationId: string | null | undefined,
): Promise<string> {
  const email = parseEmailFromAddress(platformFrom);
  if (!email) return platformFrom;
  const brand = await getPlatformBrandForOrganization(organizationId);
  return brandedFromAddress(email, brand);
}
