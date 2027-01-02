import type { Prisma } from "@prisma/client";
import { prisma } from "@/lib/prisma";
import { madeElsewhere, ownRecords } from "@/lib/auth/own-records";
import { resolveInspectionWriteReach, type SessionLike } from "@/lib/auth/assert-tenancy";
import { canPerformTransition, resolveProgressRole } from "@/lib/progress/permissions";

/**
 * The incidents on jobs the caller may close. An open high or critical incident
 * stops a job being closed, so whoever closes the job must be able to see it
 * and close it, whoever logged it and whether or not they still work there.
 * Null for anyone who can't close a job: they keep the incidents they logged.
 */
export async function incidentsOnClosableJobs(
  session: SessionLike & { user: { id: string } },
): Promise<Prisma.WHSIncidentWhereInput | null> {
  // The role comes from the database: a session can carry an old one for weeks.
  const user = await prisma.user.findUnique({
    where: { id: session.user.id },
    select: { role: true, isJuniorTechnician: true, organizationId: true },
  });
  if (!user) return null;
  const role = resolveProgressRole({ userRole: user.role, isJuniorTechnician: user.isJuniorTechnician });
  if (!canPerformTransition(role, "INVOICE_PAID", "close_claim")) return null;
  const reach = await resolveInspectionWriteReach(session);
  if (!reach.ok) return null;
  // What a colleague did for a business before this one stays with that one.
  const elsewhere = user.organizationId ? await madeElsewhere(user.organizationId) : [];
  return { inspection: elsewhere.length > 0 ? { AND: [reach.data, { NOT: elsewhere }] } : reach.data };
}

/** Every incident the caller may see: the ones they logged, and those above. */
export async function reachableIncidents(
  session: SessionLike & { user: { id: string } },
): Promise<Prisma.WHSIncidentWhereInput> {
  const own = await ownRecords(session.user.id);
  const office = await incidentsOnClosableJobs(session);
  return office ? { OR: [own, office] } : own;
}
