import type { Prisma } from "@prisma/client";

export interface IntakeClientInput {
  name: string | null;
  email: string | null;
  phone: string | null;
  address: string;
}

export type IntakeClientLink =
  | { status: "linked"; clientId: string; matchedBy: "email" | "phone" | "email_and_phone" }
  | { status: "created"; clientId: string }
  | { status: "none"; clientId: null; warning: string };

/**
 * The part of a phone number that identifies it, so "0412 345 678",
 * "+61 412 345 678" and "(04) 1234 5678" compare equal: the last nine
 * digits (an Australian number without its leading 0 or +61). Null when
 * there are fewer than nine digits, too few to identify anyone.
 */
export function phoneKey(phone: string | null | undefined): string | null {
  if (!phone) return null;
  const digits = phone.replace(/[^0-9]/g, "");
  return digits.length >= 9 ? digits.slice(-9) : null;
}

const sameName = (a: string | null, b: string | null) =>
  !!a && !!b && a.trim().replace(/\s+/g, " ").toLowerCase() === b.trim().replace(/\s+/g, " ").toLowerCase();

const none = (warning: string): IntakeClientLink => ({ status: "none", clientId: null, warning });
const PICK = "Job saved without a client; link the right one from the job.";

/**
 * Find or create the Client an office-logged job belongs to, matching on
 * BOTH email and phone (owner decision, 17/12/2026).
 *
 * Runs inside the intake transaction. A per-owner advisory lock serialises
 * intake matching, so two jobs logged at once for a new customer make one
 * client. When the match is not certain, nothing is linked: a wrong link
 * could later send one customer's portal invitation (with the property
 * address) to another, so the office picks.
 *
 * - Email matches one client, and the phone matches it or isn't on file:
 *   linked (a blank client phone is filled in; nothing else changes).
 * - Email matches but the client has a different phone, the email matches
 *   two clients (case variants), or the phone belongs to someone else: none.
 * - No email given: linked on phone only when exactly one client has that
 *   phone AND the same name. Otherwise none.
 * - Email given that no client has, while the phone is on file: none.
 * - Nothing matches: a client is created (needs a name and an email).
 */
export async function matchClientForIntake(
  tx: Prisma.TransactionClient,
  userId: string,
  input: IntakeClientInput,
): Promise<IntakeClientLink> {
  const email = input.email?.trim() || null;
  const key = phoneKey(input.phone);
  const name = input.name?.trim() || null;

  if (!email && !key) {
    return none("Job saved without a client. Add the customer's email or phone to link one.");
  }

  await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`client-match:${userId}`}))`;

  const byEmail = email
    ? await tx.client.findMany({
        where: {
          userId,
          isSample: false,
          email: { equals: email, mode: "insensitive" },
        },
        orderBy: { createdAt: "asc" },
        take: 2,
        select: { id: true, phone: true },
      })
    : [];

  // Stored phones are free text, so compare on digits in the database.
  const byPhone = key
    ? await tx.$queryRaw<Array<{ id: string; name: string; email: string }>>`
        SELECT "id", "name", "email" FROM "Client"
        WHERE "userId" = ${userId}
          AND "isSample" = false
          AND "phone" IS NOT NULL
          AND right(regexp_replace("phone", '[^0-9]', '', 'g'), 9) = ${key}
        ORDER BY "createdAt" ASC
        LIMIT 3`
    : [];

  if (byEmail.length > 1) {
    return none(`More than one client has this email. ${PICK}`);
  }

  if (byEmail.length === 1) {
    const client = byEmail[0];
    const storedKey = phoneKey(client.phone);
    if (key && storedKey && storedKey !== key) {
      return none(`This email is on file with a different phone number. ${PICK}`);
    }
    if (key && !storedKey && byPhone.some((r) => r.id !== client.id)) {
      return none(`The email and phone belong to two different clients. ${PICK}`);
    }
    if (!storedKey && input.phone && key) {
      await tx.client.update({
        where: { id: client.id, userId },
        data: { phone: input.phone },
      });
    }
    return {
      status: "linked",
      clientId: client.id,
      matchedBy: key && storedKey === key ? "email_and_phone" : "email",
    };
  }

  if (byPhone.length > 0) {
    if (email) {
      return none(`This phone number is on file for a client with a different email. ${PICK}`);
    }
    if (byPhone.length > 1) {
      return none(`More than one client has this phone number. ${PICK}`);
    }
    if (!sameName(byPhone[0].name, name)) {
      return none(`This phone number is on file under a different name. ${PICK}`);
    }
    return { status: "linked", clientId: byPhone[0].id, matchedBy: "phone" };
  }

  if (email && name) {
    // ON CONFLICT DO NOTHING: a client saved at this moment from another
    // screen (same owner and email) must not roll back the job.
    await tx.client.createMany({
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
    const created = await tx.client.findFirst({
      where: { userId, email },
      select: { id: true },
    });
    if (created) return { status: "created", clientId: created.id };
    return none(`The client record could not be created. ${PICK}`);
  }

  return none(
    email
      ? "Job saved without a client. Add the customer's name to create their client record."
      : "Job saved without a client. Add the customer's email to create their client record.",
  );
}
