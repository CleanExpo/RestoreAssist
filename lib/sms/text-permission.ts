import { resolveInspectionWrite, type SessionLike } from "@/lib/auth/assert-tenancy";
import { canUseOwnerJobActions } from "@/lib/inspections/job-actions";

/**
 * Would PATCH /api/inspections/[id] accept this caller's change to a job's
 * texts switch? It needs the owner actions AND write reach: a manager who can
 * open a colleague's job but not edit it (D-023) is not offered the switch.
 *
 * Decides what the job page shows, never whether the job opens: the caller has
 * already passed the read reach.
 */
export async function canManageClientTexts(
  session: SessionLike & { user: { id: string; role?: string | null } },
  job: { id: string; userId: string },
): Promise<boolean> {
  if (!canUseOwnerJobActions({ role: session.user.role, callerId: session.user.id, ownerId: job.userId })) {
    return false;
  }
  return (await resolveInspectionWrite(session, job.id)).ok;
}
