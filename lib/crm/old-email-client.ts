/**
 * RA-9187 — which client an update email with no recorded client went to.
 *
 * Rows written since RA-9187 carry `recipientClientId`. Older ones hold only
 * the address. An address is not an identity: two clients can share one. So an
 * old email belongs to a client only when exactly one client of the job's
 * business has that address, and that client existed when it was sent.
 * Otherwise the client is not recorded, and no client's history may show it.
 *
 * The client timeline and the job's activity feed both ask here, so an email
 * marked "client not recorded" on the job is never on a client's history.
 */
import type { Prisma } from "@prisma/client";
import { prisma } from "@/lib/prisma";

/** More than this many possible owners proves nothing about any one of them. */
const MAX_CANDIDATES = 200;

export const OLD_EMAIL_SELECT = {
  id: true,
  recipient: true,
  createdAt: true,
  inspection: {
    select: {
      inspectionNumber: true,
      userId: true,
      workspaceId: true,
      user: { select: { organizationId: true } },
    },
  },
} satisfies Prisma.ClientCommsLogSelect;

export type OldEmail = Prisma.ClientCommsLogGetPayload<{
  select: typeof OLD_EMAIL_SELECT;
}>;

const normalise = (address: string) => address.trim().toLowerCase();
const present = (values: Array<string | null | undefined>) => [
  ...new Set(values.filter((v): v is string => Boolean(v))),
];

/** Email id → the one client it can be shown to have gone to. */
export async function clientsForOldEmails(
  emails: OldEmail[],
): Promise<Map<string, string>> {
  const found = new Map<string, string>();
  const addresses = present(emails.map((e) => normalise(e.recipient)));
  if (addresses.length === 0) return found;

  const candidates = await prisma.client.findMany({
    where: {
      AND: [
        // Wider than an exact match, so a stored address with stray spaces is
        // still counted. The exact comparison is below.
        {
          OR: addresses.map((address) => ({
            email: { contains: address, mode: "insensitive" as const },
          })),
        },
        {
          OR: [
            { userId: { in: present(emails.map((e) => e.inspection.userId)) } },
            {
              user: {
                organizationId: {
                  in: present(
                    emails.map((e) => e.inspection.user.organizationId),
                  ),
                },
              },
            },
            {
              workspaceId: {
                in: present(emails.map((e) => e.inspection.workspaceId)),
              },
            },
          ],
        },
      ],
    },
    select: {
      id: true,
      email: true,
      createdAt: true,
      userId: true,
      workspaceId: true,
      user: { select: { organizationId: true } },
    },
    take: MAX_CANDIDATES + 1,
  });
  if (candidates.length > MAX_CANDIDATES) return found;

  for (const email of emails) {
    const job = email.inspection;
    const org = job.user.organizationId;
    const matches = candidates.filter(
      (c) =>
        normalise(c.email) === normalise(email.recipient) &&
        (c.userId === job.userId ||
          (org !== null && c.user.organizationId === org) ||
          (job.workspaceId !== null && c.workspaceId === job.workspaceId)),
    );
    if (matches.length === 1 && matches[0].createdAt <= email.createdAt) {
      found.set(email.id, matches[0].id);
    }
  }
  return found;
}
