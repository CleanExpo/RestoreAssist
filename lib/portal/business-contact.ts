import { getResourceTenant } from "@/lib/organization-credits";
import { prisma } from "@/lib/prisma";
import { portalInspectionWhere } from "./portal-inspection-scope";

export { telHref } from "./tel-href";

export type BusinessContact = { name: string | null; phone: string | null };

type ContactUser = {
  organization?: {
    name?: string | null;
    tradingName?: string | null;
    phone?: string | null;
  } | null;
};

export function pickBusinessContact(user: ContactUser | null | undefined): BusinessContact {
  const org = user?.organization;
  return {
    name: org?.tradingName?.trim() || org?.name?.trim() || null,
    phone: org?.phone?.trim() || null,
  };
}

const orgSelect = { name: true, tradingName: true, phone: true } as const;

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

export async function loadBusinessContactForJob(
  creatorId: string,
  createdAt: Date,
): Promise<BusinessContact | null> {
  try {
    const tenant = await getResourceTenant(creatorId, createdAt);
    if (!tenant) return null;
    if (tenant.organizationId) {
      return loadBusinessContactByOrganizationId(tenant.organizationId);
    }

    // An owner of several organisations does not prove which one owns the job.
    const owned = await prisma.organization.findMany({
      where: { ownerId: tenant.ownerId },
      select: orgSelect,
      take: 2,
    });
    return owned.length === 1 ? pickBusinessContact({ organization: owned[0] }) : null;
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
      select: { clientId: true, inspectionId: true },
    });
    if (!account?.inspectionId) return null;

    const inspection = await prisma.inspection.findFirst({
      where: portalInspectionWhere(account),
      select: { userId: true, createdAt: true },
    });
    return inspection ? loadBusinessContactForJob(inspection.userId, inspection.createdAt) : null;
  } catch {
    return null;
  }
}
