/**
 * Which organisation owns a job, as of when the job was made. The creator's
 * current organisation is the wrong answer: they may have changed teams since.
 */
import { prisma } from "@/lib/prisma";
import { getResourceTenant } from "@/lib/organization-credits";

const ORG_SELECT = {
  id: true,
  ownerId: true,
  email: true,
  createdAt: true,
  owner: { select: { email: true } },
} as const;

/**
 * The organisation that owns the job, or null for a sole trader. One owner
 * may own several organisations; when the tenant names none and the owner
 * owns more than one, no organisation is guessed.
 *
 * When the tenant is the creator themself, getResourceTenant names no
 * organisation, so one is only used when it is the owner's sole organisation
 * AND it already existed when the job was made. An organisation set up after
 * the job is not the job's, so its office and staff are not told; the owner
 * alone is.
 */
export async function resolveTenantOrganization(
  tenant: { ownerId: string; organizationId: string | null },
  jobCreatedAt: Date,
) {
  if (tenant.organizationId) {
    const org = await prisma.organization.findUnique({
      where: { id: tenant.organizationId },
      select: ORG_SELECT,
    });
    return org && org.ownerId === tenant.ownerId ? org : null;
  }
  const owned = await prisma.organization.findMany({
    where: { ownerId: tenant.ownerId },
    select: ORG_SELECT,
    take: 2,
  });
  if (owned.length !== 1) return null;
  const [org] = owned;
  return org.createdAt.getTime() <= jobCreatedAt.getTime() ? org : null;
}

/**
 * getResourceTenant answers "the creator themself" for every ADMIN before it
 * looks at membership history. A creator who has since left an organisation
 * they belonged to when the job was made is therefore not proven to be the
 * job's tenant: the job may be that organisation's work. Fail closed.
 */
export async function selfTenantUnproven(
  creatorId: string,
  jobCreatedAt: Date,
): Promise<boolean> {
  const creator = await prisma.user.findUnique({
    where: { id: creatorId },
    select: { organizationLeftAt: true },
  });
  const leftAt = creator?.organizationLeftAt;
  return leftAt instanceof Date && leftAt.getTime() > jobCreatedAt.getTime();
}

/** The organisation that owns a job, or null when that cannot be proven. */
export async function resolveJobOrganization(
  creatorId: string,
  jobCreatedAt: Date,
) {
  const tenant = await getResourceTenant(creatorId, jobCreatedAt);
  if (!tenant) return null;
  if (
    !tenant.organizationId &&
    (await selfTenantUnproven(creatorId, jobCreatedAt))
  ) {
    return null;
  }
  return resolveTenantOrganization(tenant, jobCreatedAt);
}
