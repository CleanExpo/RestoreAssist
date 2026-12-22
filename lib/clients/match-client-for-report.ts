import type { Prisma } from "@prisma/client";
import { lockClientWrites } from "@/lib/clients/client-write-lock";
import type { ClientMatchScope } from "@/lib/auth/assert-tenancy";
import { clientsHoldingEmail, usableClient } from "@/lib/clients/match-client-for-intake";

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

/**
 * Find or create the Client a new report belongs to.
 *
 * Runs inside the report-creation transaction so a refusal leaves no client
 * change behind.
 *
 * A client is matched by EMAIL only. A name is not an identity: two customers
 * called "John Smith" are two people, and the portal link, authority forms and
 * photos hang off the Client row, so merging them showed one customer the
 * other's job (walkthrough finding 2). The stored email and address are never
 * rewritten from a report; a blank phone is filled in.
 */
export async function matchClientForReport(
  tx: Prisma.TransactionClient,
  userId: string,
  input: ReportClientInput,
  scope: ClientMatchScope,
): Promise<ReportClientMatch> {
  const name = input.name.trim();
  if (input.email) await lockClientWrites(tx, userId);
  // The same matching as intake, or a job and its report end up with
  // different clients.
  let all = input.email ? await clientsHoldingEmail(tx, userId, input.email) : [];
  // An import may have added a second one while this waited for the first.
  if (all.length === 1 && input.email) all = await clientsHoldingEmail(tx, userId, input.email);
  const held = all.filter((client) => usableClient(client, scope));
  if (all.length > 0 && held.length === 0) {
    return {
      clientId: null,
      warning: "Report saved without a client link, because a client with this email can't be used.",
    };
  }
  const [existing, another] = held;
  if (another) {
    return {
      clientId: null,
      warning:
        "Report saved without a client link, because more than one client has this email. Check the customer's record in Clients.",
    };
  }
  if (existing && !existing.asTyped) {
    return {
      clientId: null,
      warning:
        "Report saved without a client link, because this customer's email is stored incorrectly in Clients. Correct it there first.",
    };
  }
  if (existing) {
    if (!existing.phone && input.phone) {
      await tx.client.update({
        where: { id: existing.id, userId },
        data: { phone: input.phone },
      });
    }
    return { clientId: existing.id };
  }
  if (input.email) {
    // Skips, rather than fails the report, if an import just saved this email.
    const [created] = await tx.client.createManyAndReturn({
      data: [
        {
          name,
          email: input.email,
          phone: input.phone || null,
          address: input.address.trim() || null,
          status: "ACTIVE",
          userId,
        },
      ],
      skipDuplicates: true,
      select: { id: true },
    });
    // An import may have saved the same address, in other capitals, meanwhile.
    if (
      !created ||
      (await clientsHoldingEmail(tx, userId, input.email)).some((client) => client.id !== created.id)
    ) {
      if (created) await tx.client.delete({ where: { id: created.id, userId } });
      return {
        clientId: null,
        warning:
          "Report saved without a client link, because this client was being added somewhere else. Check the customer's record in Clients.",
      };
    }
    return { clientId: created.id };
  }
  return {
    clientId: null,
    warning:
      "Report saved without a client link. Enter one complete email address for the client to create their client record.",
  };
}
