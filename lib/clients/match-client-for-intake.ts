import type { Prisma } from "@prisma/client";
import { encodeHtmlEntities } from "@/lib/sanitize";

export interface IntakeClientInput {
  name: string | null;
  email: string | null;
  phone: string | null;
  address: string;
}

export type IntakeClientLink =
  | {
      status: "linked";
      clientId: string;
      matchedBy: "email";
    }
  | { status: "created"; clientId: string }
  | { status: "none"; clientId: null; warning: string };

const none = (warning: string): IntakeClientLink => ({ status: "none", clientId: null, warning });
// There is no "link a client" control on the job yet, so say what can be done.
const PICK =
  "Job saved without a client. Check the customer's record in Clients; RestoreAssist support can link this job to the right client.";

const NOTE_SUPPORT = "RestoreAssist support can link this job once the client record is right.";

// Compare literally so underscores and percent signs in email addresses
// never act as wildcards.
function clientsByEmail(
  tx: Prisma.TransactionClient,
  userId: string,
  email: string,
  encodedEmail: string,
  limit: number,
) {
  return tx.$queryRaw<Array<{ id: string }>>`
    SELECT "id" FROM "Client"
    WHERE "userId" = ${userId}
      AND "isSample" = false
      AND (lower("email") = lower(${email}) OR lower("email") = lower(${encodedEmail}))
    ORDER BY "createdAt" ASC
    LIMIT ${limit}`;
}

/**
 * Match an office-logged job by email alone. Phone matching is deliberately
 * left for a later change. Only new clients receive the supplied phone.
 *
 * The advisory lock serialises intake per owner. Other screens can still
 * edit clients, so lock and re-check every existing row before linking it.
 */
export async function matchClientForIntake(
  tx: Prisma.TransactionClient,
  userId: string,
  input: IntakeClientInput,
): Promise<IntakeClientLink> {
  const email = input.email?.trim() || null;

  await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`client-match:${userId}`}))`;

  if (!email) {
    return none(
      "Job saved without a client: an email is needed to match or create one. Add the customer in Clients; " +
        NOTE_SUPPORT,
    );
  }

  // The Clients screen stores entity-encoded addresses. Intake stores plain text.
  const encodedEmail = encodeHtmlEntities(email);

  async function linkExisting(id: string): Promise<IntakeClientLink> {
    const [client] = await tx.$queryRaw<Array<{ id: string }>>`
      SELECT "id" FROM "Client"
      WHERE "id" = ${id} AND "userId" = ${userId}
        AND "isSample" = false
        AND (lower("email") = lower(${email}) OR lower("email") = lower(${encodedEmail}))
      FOR UPDATE`;
    if (!client) return none(`The client record changed while saving. ${PICK}`);
    // Another client with this email may have been saved while waiting for the lock.
    const now = await clientsByEmail(tx, userId, email!, encodedEmail, 2);
    if (now.length > 1) return none(`More than one client has this email. ${PICK}`);
    return { status: "linked", clientId: client.id, matchedBy: "email" };
  }

  const byEmail = await clientsByEmail(tx, userId, email, encodedEmail, 2);
  if (byEmail.length > 1) return none(`More than one client has this email. ${PICK}`);
  if (byEmail.length === 1) return linkExisting(byEmail[0].id);

  const name = input.name?.trim();
  if (!name) {
    return none(
      "Job saved without a client: a name is needed to create one. Add the customer in Clients; " + NOTE_SUPPORT,
    );
  }

  // ON CONFLICT DO NOTHING: a client saved at this moment from another
  // screen (same owner and email) must not roll back the job.
  const { count } = await tx.client.createMany({
    data: [
      {
        name,
        email,
        phone: input.phone || null,
        address: input.address.trim() || null,
        status: "ACTIVE",
        userId,
      },
    ],
    skipDuplicates: true,
  });
  if (count === 0) {
    const matches = await clientsByEmail(tx, userId, email, encodedEmail, 2);
    if (matches.length > 1) return none(`More than one client has this email. ${PICK}`);
    if (!matches.length) return none(`A client with this email can't be used. ${PICK}`);
    return linkExisting(matches[0].id);
  }

  // Only the exact address identifies our own insert for possible deletion.
  const row = await tx.client.findFirst({
    where: { userId, email },
    select: { id: true, isSample: true },
  });
  if (!row || row.isSample) return none(`A client with this email can't be used. ${PICK}`);

  // The unique index allows case and entity variants saved during intake.
  const others = (await clientsByEmail(tx, userId, email, encodedEmail, 3)).filter((c) => c.id !== row.id);
  if (others.length === 0) return { status: "created", clientId: row.id };
  await tx.client.delete({ where: { id: row.id } });
  if (others.length > 1) return none(`More than one client has this email. ${PICK}`);
  return linkExisting(others[0].id);
}
