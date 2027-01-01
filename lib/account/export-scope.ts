import { hasAcceptedInviteOutside } from "@/lib/account/accepted-invites";
import { prisma } from "@/lib/prisma";

/**
 * What an export may give this person: `/api/user/export` (RA-9291) and the
 * jobs CSV, `/api/inspections/export` (RA-9294).
 *
 *   full         no trace of another business: everything they created
 *   profile      a trace of another business: their own profile only, no jobs
 *   unconfirmed  membership could not be read: the same
 *
 * A trace is a leave record (either half of one), or an accepted invite to any
 * business other than the one they are in now. Records a member makes belong to
 * the business, and past membership is not kept well enough to say which of
 * someone's records came from where: only the last leave is stored, and invites
 * can be deleted. So this never sorts records by date. One trace, and no job
 * records come out.
 */
export type ExportScope = "full" | "profile" | "unconfirmed";

export async function resolveExportScope(userId: string): Promise<ExportScope> {
  try {
    const user = await prisma.user.findUnique({
      where: { id: userId },
      select: {
        id: true,
        email: true,
        createdAt: true,
        organizationId: true,
        organizationLeftAt: true,
        organizationLeftId: true,
      },
    });
    if (!user) return "unconfirmed";
    if (user.organizationLeftAt !== null || user.organizationLeftId !== null) return "profile";
    return (await hasAcceptedInviteOutside(user)) ? "profile" : "full";
  } catch (error) {
    console.error("[export-scope] membership could not be read:", error);
    return "unconfirmed";
  }
}
