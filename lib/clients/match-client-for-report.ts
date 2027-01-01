import type { Prisma } from "@prisma/client";
import type { ownRecords } from "@/lib/auth/own-records";
import { findClientByEmail, lockClient, mailboxOf, sameName } from "@/lib/clients/keep-client-details";

export interface ReportClientInput {
  name: string;
  email: string | null;
  phone: string | null;
  address: string;
}

export interface ReportClientMatch {
  clientId: string | null;
  warning?: string;
}

const unlinked = (warning: string): ReportClientMatch => ({ clientId: null, warning });

/**
 * Find or create the Client a new report belongs to.
 *
 * Runs inside the report-creation transaction so a refusal leaves no client
 * change behind.
 *
 * A client is matched by EMAIL, and must have the same name. A name is not an
 * identity: two customers called "John Smith" are two people. Nor is a mailbox:
 * two people can share one. The portal link, authority forms and photos hang
 * off the Client row, so merging them showed one customer the other's job
 * (walkthrough finding 2). The stored email and address are never rewritten
 * from a report; a blank phone is filled in.
 */
export async function matchClientForReport(
  tx: Prisma.TransactionClient,
  own: Awaited<ReturnType<typeof ownRecords>>,
  input: ReportClientInput,
): Promise<ReportClientMatch> {
  const name = input.name.trim();
  if (!input.email) {
    return unlinked(
      "Report saved without a client link. Add the client's email to create their client record.",
    );
  }
  const existing = await findClientByEmail(tx, { userId: own.userId, isSample: false }, input.email);
  if (!existing) {
    const created = await tx.client.create({
      data: {
        name,
        email: input.email,
        phone: input.phone || null,
        address: input.address.trim() || null,
        status: "ACTIVE",
        userId: own.userId,
      },
      select: { id: true },
    });
    return { clientId: created.id };
  }
  // As they are now, and until the report is saved.
  const held = await lockClient(tx, existing.id);
  const reachable =
    held &&
    (await tx.client.findFirst({
      where: { id: existing.id, ...own, workspaceId: null },
      select: { id: true },
    }));
  if (
    !reachable ||
    mailboxOf(held.email) !== mailboxOf(input.email) ||
    !sameName(held.name, name)
  ) {
    return unlinked(
      "Report saved without a client link: that email already belongs to a client with a different name.",
    );
  }
  if (input.phone) {
    await tx.client.updateMany({
      where: { id: held.id, OR: [{ phone: null }, { phone: "" }] },
      data: { phone: input.phone },
    });
  }
  return { clientId: held.id };
}
