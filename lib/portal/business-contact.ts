import { prisma } from "@/lib/prisma";
import { portalInspectionWhere } from "./portal-inspection-scope";

export { telHref } from "./tel-href";

export type BusinessContact = { name: string | null; phone: string | null };

type ContactUser = {
  businessName?: string | null;
  businessPhone?: string | null;
  organization?: {
    name?: string | null;
    tradingName?: string | null;
    phone?: string | null;
  } | null;
};

export function pickBusinessContact(user: ContactUser | null | undefined): BusinessContact {
  const org = user?.organization;
  return {
    name: org?.tradingName?.trim() || org?.name?.trim() || user?.businessName?.trim() || null,
    phone: org?.phone?.trim() || user?.businessPhone?.trim() || null,
  };
}

const orgSelect = { name: true, tradingName: true, phone: true } as const;
const userSelect = {
  businessName: true,
  businessPhone: true,
  organization: { select: orgSelect },
} as const;

export async function loadBusinessContactByOrganizationId(
  orgId: string | null | undefined,
): Promise<BusinessContact | null> {
  if (!orgId) return null;
  try {
    const organization = await prisma.organization.findUnique({
      where: { id: orgId },
      select: orgSelect,
    });
    return organization ? pickBusinessContact({ organization }) : null;
  } catch {
    return null;
  }
}

// Expired links may display business contact details only. Never use for access.
export async function loadBusinessContactForPortalToken(
  token: string,
): Promise<BusinessContact | null> {
  try {
    const account = await prisma.clientPortalAccount.findUnique({
      where: { token, revokedAt: null },
      select: {
        clientId: true,
        inspectionId: true,
        client: { select: { user: { select: userSelect } } },
      },
    });
    if (!account) return null;
    if (!account.inspectionId) return pickBusinessContact(account.client.user);

    const inspection = await prisma.inspection.findFirst({
      where: portalInspectionWhere(account),
      select: { user: { select: userSelect } },
    });
    return inspection ? pickBusinessContact(inspection.user) : null;
  } catch {
    return null;
  }
}
