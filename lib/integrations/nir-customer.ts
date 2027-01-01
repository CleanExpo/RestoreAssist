/**
 * Which customer in the other system a client is.
 *
 * Two people can have the same name, and an invoice put on the wrong one goes
 * to somebody else. A client keeps the customer they were given, per company.
 * The first time, a name counts only when nothing else speaks against it.
 */
import { prisma } from "@/lib/prisma";
import { cameIn, readMarks } from "./synced-marks";

const SCOPE = "nir-customer";
const KEEP_UNTIL = new Date("9999-01-01T00:00:00.000Z");
/** More than this many of one name can't be told apart here anyway. */
export const SAME_NAME_LIMIT = 50;

export interface Customer {
  id: string;
  emails: Array<string | null | undefined>;
  phones: Array<string | null | undefined>;
}

interface Client {
  clientId?: string;
  clientName: string;
  clientEmail?: string;
  clientPhone?: string;
}

interface Books {
  integrationId: string;
  company: string;
  /** What to call the system in a message. */
  name: string;
}

const keyOf = ({ integrationId, company }: Books, clientId: string) =>
  `${SCOPE}:${integrationId}:${company}:${clientId}`;

const email = (value: string | null | undefined) => value?.trim().toLowerCase() || null;
/** The same number with and without its country: +61 412 345 678, 0412 345 678. */
const phone = (value: string | null | undefined) => {
  const digits = (value ?? "").replace(/\D/g, "");
  return digits.length >= 8 ? digits.slice(-8) : null;
};

/** Whether their details say it is the same person, say it isn't, or don't say. */
function compare(client: Client, customer: Customer): "same" | "other" | "unknown" {
  const ask = (mine: string | null, theirs: Array<string | null>) => {
    const known = theirs.filter(Boolean);
    return !mine || known.length === 0 ? null : known.includes(mine);
  };
  const byEmail = ask(email(client.clientEmail), customer.emails.map(email));
  const byPhone = ask(phone(client.clientPhone), customer.phones.map(phone));
  if (byEmail) return "same";
  if (byEmail === false) return byPhone ? "unknown" : "other";
  return byPhone === null ? "unknown" : byPhone ? "same" : "other";
}

/**
 * The customer's id, or the name to make a new one under. Throws when several
 * could be meant: choosing one would be a guess.
 */
export async function customerFor(
  client: Client,
  books: Books,
  search: () => Promise<Customer[]>,
): Promise<{ id: string } | { createAs: string }> {
  const { clientId } = client;
  if (clientId) {
    const kept = await prisma.idempotencyRecord.findUnique({
      where: { cacheKey: keyOf(books, clientId) },
      select: { responseBody: true },
    });
    if (kept?.responseBody) return { id: kept.responseBody };
    const imported = (
      await prisma.externalClient.findMany({
        where: { integrationId: books.integrationId, contactId: clientId, ...cameIn },
        select: { externalId: true, rawData: true },
        take: SAME_NAME_LIMIT,
      })
    ).filter(({ rawData }) => {
      const marks = readMarks(rawData);
      return marks.company === books.company && !marks.gone;
    });
    if (imported.length === 1) return { id: imported[0].externalId };
  }

  const found = await search();
  if (found.length === 0) return { createAs: client.clientName };
  const answers = found.map((customer) => ({ customer, is: compare(client, customer) }));
  const same = answers.filter(({ is }) => is === "same");
  if (same.length === 1) return { id: same[0].customer.id };
  if (answers.every(({ is }) => is === "other")) {
    // QuickBooks and Xero refuse a second customer of the same name.
    return { createAs: `${client.clientName} (${client.clientEmail?.trim() || client.clientPhone?.trim()})` };
  }
  if (found.length === 1 && !(clientId && (await nameIsShared(clientId, client.clientName)))) {
    return { id: found[0].id };
  }
  throw new Error(
    `${books.name} has ${found.length === 1 ? "a customer" : "more than one customer"} called ${client.clientName}, and nothing shows which is this job's client. Put this client's email on the right customer in ${books.name}, and on the client here, then send the job again.`,
  );
}

/** Whether the business has another client of this name. */
async function nameIsShared(clientId: string, name: string): Promise<boolean> {
  const client = await prisma.client.findUnique({ where: { id: clientId }, select: { userId: true } });
  if (!client) return false;
  const others = await prisma.client.count({
    where: { userId: client.userId, id: { not: clientId }, name: { equals: name.trim(), mode: "insensitive" } },
  });
  return others > 0;
}

/** Keeps which customer a client was given, for their next job. */
export async function rememberCustomer(clientId: string | undefined, books: Books, id: string): Promise<void> {
  if (!clientId) return;
  const cacheKey = keyOf(books, clientId);
  await prisma.idempotencyRecord.upsert({
    where: { cacheKey },
    create: {
      cacheKey, scope: SCOPE, key: clientId, fingerprint: books.company, status: "COMPLETE",
      responseBody: id, expiresAt: KEEP_UNTIL,
    },
    update: { responseBody: id },
    select: { id: true },
  });
}

/**
 * After a refusal that speaks of the customer, who may have been removed or
 * merged there. Any other refusal says nothing about who they are.
 */
export async function forgetCustomer(
  clientId: string | undefined,
  books: Books,
  refusal: string,
): Promise<void> {
  if (!clientId || !/customer|contact/i.test(refusal)) return;
  await prisma.idempotencyRecord.deleteMany({ where: { cacheKey: keyOf(books, clientId) } });
}
