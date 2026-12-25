import { prisma } from "@/lib/prisma";
import { getMembershipStart } from "@/lib/organization-credits";

/**
 * What the personal data export (`/api/user/export`) may include.
 *
 * Records a member makes inside a business are the business's (WP-04, the
 * same rule as `businessWorkBlocksDeletion` and the tenancy layer's
 * `leftWindow`). Before this, the export selected by `userId` only, so a
 * technician, or a removed member who keeps their login, could download the
 * business's client list, jobs and estimates (gap sweep 17/12/2026, item 6).
 *
 *   full      the business owner, an ADMIN, or a solo account: their own records
 *   personal  any other current member: their profile only
 *   window    a removed member: their records made outside the membership
 *             window; an unproven join date counts the whole history before
 *             the leave as the business's
 *
 * Decided from the database row, never the JWT role (rule 3). Fails closed: no
 * user row is `personal`.
 */
export type ExportScope =
  | { kind: "full" }
  | { kind: "personal" }
  | { kind: "window"; from: Date; until: Date };

export async function resolveExportScope(userId: string): Promise<ExportScope> {
  const user = await prisma.user.findUnique({
    where: { id: userId },
    select: {
      role: true,
      email: true,
      organizationId: true,
      organization: { select: { ownerId: true } },
      organizationLeftAt: true,
      organizationLeftId: true,
    },
  });
  if (!user) return { kind: "personal" };

  const org = user.organizationId;
  if (typeof org === "string" && org.length > 0) {
    if (user.organization?.ownerId === userId || user.role === "ADMIN") {
      return { kind: "full" };
    }
    return { kind: "personal" };
  }

  if (user.organizationLeftAt && user.organizationLeftId) {
    const from =
      (await getMembershipStart(userId, user.email, user.organizationLeftId)) ??
      new Date(0);
    return { kind: "window", from, until: user.organizationLeftAt };
  }

  return { kind: "full" };
}

/** The `where` for the user's own records under this scope; `null` means export none. */
export function exportRecordWhere(
  userId: string,
  scope: ExportScope,
): Record<string, unknown> | null {
  if (scope.kind === "personal") return null;
  if (scope.kind === "window") {
    return {
      userId,
      NOT: { createdAt: { gte: scope.from, lt: scope.until } },
    };
  }
  return { userId };
}
