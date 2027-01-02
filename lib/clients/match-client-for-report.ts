import type { Prisma } from "@prisma/client";
import type { ClientMatchScope } from "@/lib/auth/assert-tenancy";
import { lockClient, lockMailbox, mailboxOf, sameName } from "@/lib/clients/keep-client-details";
import { clientsByEmail, storedSpellings } from "@/lib/clients/match-client-for-intake";
import { lowerPlainEmail } from "@/lib/validation/email";

export interface ReportClientInput {
  name: string;
  email: string | null;
  phone: string | null;
  address: string;
  /** The client of the job this report is for. Its invoice goes to them. */
  jobClientId?: string | null;
}

export interface ReportClientMatch {
  clientId: string | null;
  warning?: string;
}

const unlinked = (why: string): ReportClientMatch => ({
  clientId: null,
  warning: `Report saved without a client link${why}`,
});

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
  const { usable, blocked } = await clientsByEmail(tx, userId, spellings, scope);
  if (blocked) {
    return unlinked(": that email belongs to a client kept for another business or workspace.");
  }
  // Which of them this report is for is not ours to guess.
  if (usable.length > 1) {
    return unlinked(": more than one client has that email. Correct or remove the extra one in Clients.");
  }
  // One job has one customer: the report must not go to somebody else.
  if (input.jobClientId && usable[0]?.id !== input.jobClientId) {
    return unlinked(": the job it is for belongs to a different client. Check the client's name and email.");
  }
  if (usable.length === 0) {
    // A sample client can hold the address. That must not stop the report.
    const [created] = await tx.client.createManyAndReturn({
      data: [{
        name,
        email: input.email,
        phone: input.phone || null,
        address: input.address.trim() || null,
        status: "ACTIVE",
        userId,
      }],
      skipDuplicates: true,
      select: { id: true },
    });
    return created
      ? { clientId: created.id }
      : unlinked(": that email is on a sample client. Change it or delete the sample in Clients.");
  }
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
