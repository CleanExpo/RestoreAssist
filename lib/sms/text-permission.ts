import { prisma } from "@/lib/prisma";
import {
  resolveClientReach,
  resolveInspectionWrite,
  type SessionLike,
} from "@/lib/auth/assert-tenancy";
import { canUseOwnerJobActions } from "@/lib/inspections/job-actions";
import { jobOrganisation, toMobileE164 } from "./client-texts";

export interface ClientTextControls {
  /** PATCH /api/inspections/[id] would accept this caller's change to the switch. */
  canManageTexts: boolean;
  /** The linked client's number, only when the caller may also see that client. */
  client?: { phone: string | null };
  /** Texts are on, but for a number the client no longer has: the sender refuses. */
  smsNumberChanged?: boolean;
}

/**
 * Owner actions on a job, by the role in the database. The session keeps a role
 * for weeks after a demotion, and texts spend the business's own money.
 */
export async function hasOwnerJobActions(userId: string, ownerId: string): Promise<boolean> {
  const caller = await prisma.user.findUnique({ where: { id: userId }, select: { role: true } });
  return canUseOwnerJobActions({ role: caller?.role, callerId: userId, ownerId });
}

/**
 * The linked client, only when this caller may also see that client. Managing a
 * job is not seeing its client: a former employee's job can be linked to a
 * client of their own.
 */
export async function reachableClient(
  session: SessionLike,
  clientId: string,
): Promise<{ phone: string | null; pulseOptOut: boolean } | null> {
  const reach = await resolveClientReach(session);
  if (!reach.ok) return null;
  return prisma.client.findFirst({
    where: { AND: [{ id: clientId }, reach.data] },
    select: { phone: true, pulseOptOut: true },
  });
}

/**
 * What the job page may show this caller about texting the client. Managing
 * texts needs the owner actions AND write reach: a manager who can open a
 * colleague's job but not edit it (D-023) is not offered the switch.
 *
 * Decides what the page shows, never whether the job opens: the caller has
 * already passed the read reach.
 */
export async function clientTextControls(
  session: SessionLike & { user: { id: string } },
  job: { id: string; userId: string; createdAt: Date; clientId: string | null },
): Promise<ClientTextControls> {
  if (
    !(await hasOwnerJobActions(session.user.id, job.userId)) ||
    !(await resolveInspectionWrite(session, job.id)).ok
  ) {
    return { canManageTexts: false };
  }
  if (!job.clientId) return { canManageTexts: true };

  const client = await reachableClient(session, job.clientId);
  if (!client) return { canManageTexts: true };

  const consent = await prisma.inspection.findUnique({
    where: { id: job.id },
    select: { smsUpdatesEnabled: true, smsConsentMobile: true },
  });
  let smsNumberChanged = false;
  if (consent?.smsUpdatesEnabled) {
    const org = await jobOrganisation(job.userId, job.createdAt);
    const mobile = toMobileE164(client.phone, org?.country === "NZ" ? "NZ" : "AU");
    smsNumberChanged = mobile !== consent.smsConsentMobile;
  }
  return { canManageTexts: true, client: { phone: client.phone }, smsNumberChanged };
}
