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
 * digits (an Australian number without its leading 0 or +61; NZ numbers
 * are compared the same way). Null when there are too few digits to trust.
 */
export function phoneKey(phone: string | null | undefined): string | null {
  if (!phone) return null;
  const digits = phone.replace(/[^0-9]/g, "");
  return digits.length >= 8 ? digits.slice(-9) : null;
}

/**
 * Find or create the Client an office-logged job belongs to, matching on
 * BOTH email and phone (owner decision, 17/12/2026).
 *
 * Runs inside the intake transaction. A per-owner advisory lock serialises
 * matching, so two jobs logged at once for a new customer make one client,
 * not two.
 *
 * - Email and phone both point at one client: linked.
 * - Only one of them is on file: linked to that client. A blank phone on the
 *   client is filled in; nothing else on the client is rewritten.
 * - They point at two different clients: no link. Guessing would show one
 *   customer another's job, so the office picks.
 * - Phone matches but the job gives a different email: no link. A shared
 *   household or office line is not proof it's the same person.
 * - Nothing matches: a client is created when there is a name and an email
 *   (a Client row requires an email). Otherwise no link, with a warning.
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
    return {
      status: "none",
      clientId: null,
      warning: "Job saved without a client. Add the customer's email or phone to link one.",
    };
  }

  await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`client-match:${userId}`}))`;

  const byEmail = email
    ? await tx.client.findFirst({
        where: {
          userId,
          isSample: false,
          email: { equals: email, mode: "insensitive" },
        },
        orderBy: { createdAt: "asc" },
        select: { id: true, phone: true },
      })
    : null;

  // Stored phones are free text, so compare on digits in the database.
  const byPhoneRows = key
    ? await tx.$queryRaw<Array<{ id: string; email: string }>>`
        SELECT "id", "email" FROM "Client"
        WHERE "userId" = ${userId}
          AND "isSample" = false
          AND "phone" IS NOT NULL
          AND right(regexp_replace("phone", '[^0-9]', '', 'g'), 9) = ${key}
        ORDER BY "createdAt" ASC
        LIMIT 2`
    : [];

  if (byEmail) {
    const phoneElsewhere = byPhoneRows.find((r) => r.id !== byEmail.id);
    const phoneHere = byPhoneRows.some((r) => r.id === byEmail.id);
    if (phoneElsewhere && !phoneHere) {
      return {
        status: "none",
        clientId: null,
        warning:
          "The email and phone belong to two different clients. Job saved without a client; link the right one from the job.",
      };
    }
    if (!byEmail.phone && input.phone) {
      await tx.client.update({
        where: { id: byEmail.id, userId },
        data: { phone: input.phone },
      });
    }
    return {
      status: "linked",
      clientId: byEmail.id,
      matchedBy: phoneHere ? "email_and_phone" : "email",
    };
  }

  if (byPhoneRows.length > 1) {
    return {
      status: "none",
      clientId: null,
      warning:
        "More than one client has this phone number. Job saved without a client; link the right one from the job.",
    };
  }
  if (byPhoneRows.length === 1) {
    const match = byPhoneRows[0];
    if (email && match.email.trim().toLowerCase() !== email.toLowerCase()) {
      return {
        status: "none",
        clientId: null,
        warning:
          "This phone number is on file for a client with a different email. Job saved without a client; link the right one from the job.",
      };
    }
    return { status: "linked", clientId: match.id, matchedBy: "phone" };
  }

  if (email && name) {
    const created = await tx.client.create({
      data: {
        name,
        email,
        phone: input.phone || null,
        address: input.address.trim() || null,
        status: "ACTIVE",
        userId,
      },
      select: { id: true },
    });
    return { status: "created", clientId: created.id };
  }

  return {
    status: "none",
    clientId: null,
    warning: email
      ? "Job saved without a client. Add the customer's name to create their client record."
      : "Job saved without a client. Add the customer's email to create their client record.",
  };
}
