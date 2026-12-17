import type { JobClientType, Prisma } from "@prisma/client";
import type { ClientMatchScope } from "@/lib/auth/assert-tenancy";
import { lockClientWrites } from "@/lib/clients/client-write-lock";
import { isWholeEmail } from "@/lib/contact-email";
import { decodeSanitizedEntities, encodeHtmlEntities } from "@/lib/sanitize";
import { lowerPlainEmail, parseEmail } from "@/lib/validation/email";

export interface IntakeClientInput {
  clientType: JobClientType;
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

/** The address as typed, plus the encoded ways a client record may hold it. */
function storedSpellings(email: string): string[] {
  const spellings = [email];
  // An address sent already encoded must still find the plain one.
  let plain = email;
  while (decodeSanitizedEntities(plain) !== plain) {
    plain = decodeSanitizedEntities(plain);
    spellings.push(plain);
  }
  for (const quote of ["&#x27;", "&#039;", "&#39;"]) {
    let stored = encodeHtmlEntities(plain).replaceAll("&#x27;", quote);
    // Each save of the client form used to encode the address once more.
    // Client emails were cut at 320 characters, so nothing longer is stored.
    while (stored.length <= 320) {
      spellings.push(stored);
      const again = encodeHtmlEntities(stored);
      if (again === stored) break;
      stored = again;
    }
  }
  return [...new Set(spellings.map((s) => s.toLowerCase()))];
}

interface Placed {
  createdAt: Date;
  /** Set by an accounting import. */
  workspaceId: string | null;
}

/** Not another workspace's client, nor one kept by a business they have left. */
export function usableClient(client: Placed, scope: ClientMatchScope): boolean {
  if (client.workspaceId && client.workspaceId !== scope.workspaceId) return false;
  const left = scope.leftWindow;
  return !(left && client.createdAt >= left.from && client.createdAt < left.until);
}

// Compare literally so underscores and percent signs in email addresses
// never act as wildcards.
async function clientsByEmail(
  tx: Prisma.TransactionClient,
  userId: string,
  spellings: string[],
  scope: ClientMatchScope,
) {
  const rows = await tx.$queryRaw<Array<{ id: string } & Placed>>`
    SELECT "id", "createdAt", "workspaceId" FROM "Client"
    WHERE "userId" = ${userId}
      AND "isSample" = false
      AND lower(btrim("email", ' \t\n\v\f\r\u00a0\u1680\u2000\u2001\u2002\u2003\u2004\u2005\u2006\u2007\u2008\u2009\u200a\u2028\u2029\u202f\u205f\u3000\ufeff')) = ANY(${spellings})
    ORDER BY "createdAt" ASC`;
  const usable = rows.filter((row) => usableClient(row, scope));
  // True when the address is taken, but only by clients this job can't use.
  const hidden = rows.length > usable.length;
  return { usable, hidden, blocked: hidden && usable.length === 0 };
}

/**
 * Clients already holding this address: in any capitalisation, with spaces
 * around it, or encoded by an older save. Locked for the caller.
 */
export async function clientsHoldingEmail(
  tx: Pick<Prisma.TransactionClient, "$queryRaw">,
  userId: string,
  email: string,
): Promise<Array<{ id: string; email: string; phone: string | null; asTyped: boolean } & Placed>> {
  const spellings = storedSpellings(email.trim());
  const rows = await tx.$queryRaw<Array<{ id: string; email: string; phone: string | null } & Placed>>`
    SELECT "id", "email", "phone", "createdAt", "workspaceId" FROM "Client"
    WHERE "userId" = ${userId}
      AND "isSample" = false
      AND lower(btrim("email", ' \t\n\v\f\r\u00a0\u1680\u2000\u2001\u2002\u2003\u2004\u2005\u2006\u2007\u2008\u2009\u200a\u2028\u2029\u202f\u205f\u3000\ufeff')) = ANY(${spellings})
    ORDER BY "createdAt" ASC
    FOR UPDATE`;
  return rows.map((row) => ({
    ...row,
    asTyped: lowerPlainEmail(row.email) === spellings[0],
  }));
}

/**
 * Match an office-logged job by email alone. Phone matching is deliberately
 * left for a later change. Only new clients receive the supplied phone.
 *
 * The client write lock covers the screens that add or change a client email.
 * The Zoho import does not take it, so lock and re-check an existing row as well.
 */
export async function matchClientForIntake(
  tx: Prisma.TransactionClient,
  userId: string,
  input: IntakeClientInput,
  scope: ClientMatchScope,
): Promise<IntakeClientLink> {
  const email = input.email?.trim() || null;

  // Invoices go to the linked client. On these jobs that is not the insured.
  if (input.clientType !== "CLIENT") {
    return none(
      "Job saved without a client, because the person at the property may not be who you invoice. " +
        "RestoreAssist support can link this job to the right client.",
    );
  }

  if (!email) {
    return none(
      "Job saved without a client: an email is needed to match or create one. Add the customer in Clients; " +
        NOTE_SUPPORT,
    );
  }

  // The shared check refuses a list, a doubled dot and the like. It is also
  // stricter than mail itself, so it only stops the link, never the job.
  if (!parseEmail(email) || !isWholeEmail(email)) {
    return none(`Job saved without a client: check the email address. ${NOTE_SUPPORT}`);
  }

  await lockClientWrites(tx, userId);
  const spellings = storedSpellings(email);

  async function linkExisting(id: string): Promise<IntakeClientLink> {
    const [client] = await tx.$queryRaw<Array<{ id: string; email: string }>>`
      SELECT "id", "email" FROM "Client"
      WHERE "id" = ${id} AND "userId" = ${userId}
        AND "isSample" = false
        AND lower(btrim("email", ' \t\n\v\f\r\u00a0\u1680\u2000\u2001\u2002\u2003\u2004\u2005\u2006\u2007\u2008\u2009\u200a\u2028\u2029\u202f\u205f\u3000\ufeff')) = ANY(${spellings})
      FOR UPDATE`;
    if (!client) return none(`The client record changed while saving. ${PICK}`);
    // Another client with this email may have been saved while waiting for the lock.
    const { usable: now } = await clientsByEmail(tx, userId, spellings, scope);
    if (now.length > 1) return none(`More than one client has this email. ${PICK}`);
    if (now[0]?.id !== client.id) return none(`The client record changed while saving. ${PICK}`);
    // The Clients screen saves ' and & in an encoded form that mail cannot
    // reach, so linking would send this job's emails nowhere.
    if (lowerPlainEmail(client.email) !== spellings[0]) {
      return none(
        "Job saved without a client: this customer's email is stored incorrectly in Clients. " + NOTE_SUPPORT,
      );
    }
    return { status: "linked", clientId: client.id, matchedBy: "email" };
  }

  const { usable: byEmail, blocked } = await clientsByEmail(tx, userId, spellings, scope);
  if (blocked) return none(`A client with this email can't be used. ${PICK}`);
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
    const { usable: matches } = await clientsByEmail(tx, userId, spellings, scope);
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
  const after = await clientsByEmail(tx, userId, spellings, scope);
  const others = after.usable.filter((c) => c.id !== row.id);
  if (others.length === 0 && !after.hidden) return { status: "created", clientId: row.id };
  await tx.client.delete({ where: { id: row.id } });
  if (others.length > 1) return none(`More than one client has this email. ${PICK}`);
  if (!others.length) return none(`A client with this email can't be used. ${PICK}`);
  return linkExisting(others[0].id);
}
