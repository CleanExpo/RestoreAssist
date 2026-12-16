import type { Prisma } from "@prisma/client";

export interface IntakeClientInput {
  name: string | null;
  email: string | null;
  phone: string | null;
  address: string;
  /** The business's country, for reading a national number (0…). Default AU. */
  country?: "AU" | "NZ";
}

export type IntakeClientLink =
  | {
      status: "linked";
      clientId: string;
      matchedBy: "email" | "phone" | "email_and_phone";
      /** The client's blank phone was filled in, so its CRM record needs a push. */
      phoneFilled?: true;
    }
  | { status: "created"; clientId: string }
  | { status: "none"; clientId: null; warning: string };

/**
 * The whole number in international form, as digits without the "+", so
 * "0412 345 678", "+61 412 345 678" and "(04) 1234 5678" compare equal
 * ("61412345678"), while "+44 7412 345 678" never equals an Australian
 * number that shares its last digits. A national number (leading 0) is read
 * in the business's country. Null when the number cannot be placed: too
 * short (an 8-digit local number has no area code) or no country to read
 * it in.
 */
export function phoneKey(phone: string | null | undefined, country: "AU" | "NZ" = "AU"): string | null {
  if (!phone) return null;
  const raw = phone.trim();
  const digits = raw.replace(/[^0-9]/g, "");
  let intl: string | null = null;
  if (raw.startsWith("+")) intl = digits;
  else if (digits.startsWith("00")) intl = digits.slice(2);
  else if (digits.startsWith("0")) intl = (country === "NZ" ? "64" : "61") + digits.slice(1);
  if (!intl || intl.length < 10 || intl.length > 15) return null;
  return intl;
}

/** The last 8 digits: a database pre-filter that every match must share. */
const phoneTail = (key: string) => key.slice(-8);

const sameName = (a: string | null, b: string | null) =>
  !!a && !!b && a.trim().replace(/\s+/g, " ").toLowerCase() === b.trim().replace(/\s+/g, " ").toLowerCase();

const none = (warning: string): IntakeClientLink => ({ status: "none", clientId: null, warning });
// There is no "link a client" control on the job yet, so say what can be done.
const PICK =
  "Job saved without a client. Check the customer's record in Clients; RestoreAssist support can link this job to the right client.";

const isBlank = (v: string | null | undefined) => !v || !v.trim();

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
  const country = input.country ?? "AU";
  const key = phoneKey(input.phone, country);
  const keyOf = (p: string | null | undefined) => phoneKey(p, country);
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

  // Stored phones are free text: the database narrows on the last 8 digits,
  // then each candidate's whole number is compared here.
  const byPhone = key
    ? (
        await tx.$queryRaw<Array<{ id: string; name: string; email: string; phone: string | null }>>`
          SELECT "id", "name", "email", "phone" FROM "Client"
          WHERE "userId" = ${userId}
            AND "isSample" = false
            AND "phone" IS NOT NULL
            AND right(regexp_replace("phone", '[^0-9]', '', 'g'), 8) = ${phoneTail(key)}
          ORDER BY "createdAt" ASC
          LIMIT 50`
      )
        .filter((r) => keyOf(r.phone) === key)
        .slice(0, 3)
    : [];

  if (byEmail.length > 1) {
    return none(`More than one client has this email. ${PICK}`);
  }

  if (byEmail.length === 1) {
    return linkOnEmail(tx, userId, byEmail[0], { key, keyOf, phone: input.phone, byPhone });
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
    const row = await tx.client.findFirst({
      where: { userId, email },
      select: { id: true, phone: true, isSample: true },
    });
    if (count === 1 && row && !row.isSample) return { status: "created", clientId: row.id };
    // Nothing was inserted: a client with this email already exists (saved
    // from another screen just now, or a sample record). Link it only if it
    // passes the same checks as any email match; never a sample client.
    if (!row || row.isSample) return none(`A client with this email can't be used. ${PICK}`);
    return linkOnEmail(tx, userId, row, { key, keyOf, phone: input.phone, byPhone });
  }

  return none(
    email
      ? "Job saved without a client. Add the customer's name to create their client record."
      : "Job saved without a client. Add the customer's email to create their client record.",
  );
}

/**
 * Link to the one client whose email matched, when the phone agrees or the
 * client has none on file. A blank phone is filled in only while it is
 * still blank, so a number saved meanwhile is never overwritten.
 */
async function linkOnEmail(
  tx: Prisma.TransactionClient,
  userId: string,
  client: { id: string; phone: string | null },
  ctx: {
    key: string | null;
    keyOf: (p: string | null | undefined) => string | null;
    phone: string | null;
    byPhone: Array<{ id: string }>;
  },
): Promise<IntakeClientLink> {
  const { key, keyOf, byPhone } = ctx;
  const storedBlank = isBlank(client.phone);
  // A number on file that differs, or can't be read to compare: not certain.
  if (key && !storedBlank && keyOf(client.phone) !== key) {
    return none(`This email is on file with a different phone number. ${PICK}`);
  }
  if (key && storedBlank && byPhone.some((r) => r.id !== client.id)) {
    return none(`The email and phone belong to two different clients. ${PICK}`);
  }
  let phoneFilled = false;
  if (storedBlank && key && ctx.phone) {
    const { count } = await tx.client.updateMany({
      where: { id: client.id, userId, phone: client.phone },
      data: { phone: ctx.phone },
    });
    phoneFilled = count === 1;
  }
  return {
    status: "linked",
    clientId: client.id,
    matchedBy: key && !storedBlank ? "email_and_phone" : "email",
    ...(phoneFilled ? { phoneFilled: true as const } : {}),
  };
}
