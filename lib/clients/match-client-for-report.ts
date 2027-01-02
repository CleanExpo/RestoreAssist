import type { Prisma } from "@prisma/client";
import type { ClientMatchScope } from "@/lib/auth/assert-tenancy";
import { lockClient, lockMailbox, mailboxOf, sameName } from "@/lib/clients/keep-client-details";
import { storedSpellings, usableClient } from "@/lib/clients/match-client-for-intake";
import { lowerPlainEmail } from "@/lib/validation/email";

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

const unlinked = (why: string): ReportClientMatch => ({
  clientId: null,
  warning: `Report saved without a client link${why}`,
});

/** Every client with this mailbox, in capitals or not, however it was saved. */
async function clientsAtMailbox(tx: Prisma.TransactionClient, userId: string, spellings: string[]) {
  // The database would read "_" and "%" in an email as standing for any letters.
  const saved = spellings.map((spelling) => ({
    email: { equals: spelling.replace(/[\\%_]/g, "\\$&"), mode: "insensitive" as const },
  }));
  const alike = await tx.client.findMany({
    where: { userId, isSample: false, ...(saved.length === 1 ? saved[0] : { OR: saved }) },
    select: { id: true, email: true, workspaceId: true, createdAt: true },
    orderBy: { createdAt: "asc" },
    take: 50,
  });
  return alike.filter((client) => spellings.includes(lowerPlainEmail(client.email)));
}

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
 *
 * Which clients count is the same as for a new job (ClientMatchScope).
 */
export async function matchClientForReport(
  tx: Prisma.TransactionClient,
  userId: string,
  scope: ClientMatchScope,
  input: ReportClientInput,
): Promise<ReportClientMatch> {
  const name = input.name.trim();
  if (!input.email) {
    return unlinked(". Add the client's email to create their client record.");
  }
  await lockMailbox(tx, userId, input.email);
  const spellings = storedSpellings(input.email);
  const existing = await clientsAtMailbox(tx, userId, spellings);
  if (existing.length === 0) {
    const created = await tx.client.create({
      data: {
        name,
        email: input.email,
        phone: input.phone || null,
        address: input.address.trim() || null,
        status: "ACTIVE",
        userId,
      },
      select: { id: true },
    });
    return { clientId: created.id };
  }
  const usable = existing.filter((client) => usableClient(client, scope));
  if (usable.length === 0) {
    return unlinked(": that email belongs to a client kept for another business or workspace.");
  }
  // Which of them this report is for is not ours to guess.
  if (usable.length > 1) return unlinked(": more than one client has that email.");
  // As they are now, and until the report is saved.
  const held = await lockClient(tx, usable[0].id);
  if (!held || !spellings.includes(lowerPlainEmail(held.email))) {
    return unlinked(": the client record changed while saving.");
  }
  if (!sameName(held.name, name)) {
    return unlinked(": that email already belongs to a client with a different name.");
  }
  // Mail can't reach an address saved in its encoded form.
  if (mailboxOf(held.email) !== mailboxOf(input.email)) {
    return unlinked(": this client's email is stored incorrectly in Clients. Correct it there.");
  }
  if (input.phone) {
    await tx.client.updateMany({
      where: { id: held.id, OR: [{ phone: null }, { phone: "" }] },
      data: { phone: input.phone },
    });
  }
  return { clientId: held.id };
}
