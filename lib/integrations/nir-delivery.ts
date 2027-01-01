/**
 * One delivery of a report to a connected system.
 *
 * MYOB, QuickBooks and ServiceM8 make a new invoice or job each time they are
 * asked, so sending the same report twice would bill the work twice. Each
 * delivery is claimed before anything is sent and keeps what came back.
 */
import { createHash } from "crypto";
import { Prisma } from "@prisma/client";
import { prisma } from "@/lib/prisma";

const SCOPE = "nir-delivery";
/** A delivery is remembered for as long as the report could be sent again. */
const KEEP_UNTIL = new Date("9999-01-01T00:00:00.000Z");

/** Longer than any send takes: until then a claim may still be at work. */
const STILL_SENDING_MS = 5 * 60_000;

/** The create request may have been carried out: nothing readable came back. */
export class UnconfirmedCreateError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "UnconfirmedCreateError";
  }
}

/** Runs a step from which a failure no longer means that nothing was created. */
export async function confirming<T>(step: () => Promise<T>): Promise<T> {
  try {
    return await step();
  } catch (error) {
    throw new UnconfirmedCreateError(error instanceof Error ? error.message : String(error));
  }
}

/** The error for a create that was answered, but not with a success. */
export function createFailed(status: number, message: string): Error {
  return status >= 500 || status === 408 ? new UnconfirmedCreateError(message) : new Error(message);
}

/** Saves a note about a failure. Not being able to says nothing about what was created. */
export async function noted(save: () => Promise<unknown>): Promise<void> {
  await save().catch((error) => console.error("[NIR Sync] failure not saved:", error));
}

export interface Delivered {
  externalId?: string;
  externalReference?: string;
  warning?: string;
}

export type DeliveryClaim =
  /** Nothing has been sent: this caller sends it. */
  | { state: "send"; keep: (result: Delivered) => Promise<void>; release: () => Promise<void> }
  /** Sent before. `changed` when the report no longer says what was sent. */
  | { state: "sent"; result: Delivered; changed: boolean }
  /** Sent before, to another company this connection was signed in to then. */
  | { state: "elsewhere"; result: Delivered }
  /** Being sent now, or sent without a readable answer. */
  | { state: "unconfirmed" };

/** What a delivery is of, and where it goes. */
export interface Destination {
  integrationId: string;
  reportId: string;
  /** The company in the other system. Signing in again can change it. */
  company: string;
}

/** Read under the lock that a second delivery takes on the first. */
type Saved = { id: string; status: string; responseBody: string | null; fingerprint: string };

/**
 * `again` names one decision to send a report once more. Asked with the same
 * name, it answers with what that delivery did, as the first one does.
 */
export async function claimDelivery(
  { integrationId, reportId, company }: Destination,
  payload: unknown,
  again?: string,
): Promise<DeliveryClaim> {
  const cacheKey = `${SCOPE}:${integrationId}:${reportId}`;
  const againKey = again && `${cacheKey}:again:${again}`;
  const fingerprint = createHash("sha256").update(JSON.stringify(payload)).digest("hex");
  const find = (key: string) => prisma.idempotencyRecord.findUnique({ where: { cacheKey: key } });
  const claim = (key: string) => ({
    data: {
      cacheKey: key, scope: SCOPE, key: reportId, fingerprint,
      responseBody: JSON.stringify({ company }), expiresAt: KEEP_UNTIL,
    },
    select: { id: true },
  });
  const answer = (record: Saved) => earlier(record, fingerprint, company);

  const asked = await find(againKey ?? cacheKey);
  if (asked) return answer(asked);

  let mine: { id: string };
  /** What the report's own record said of the delivery before, if there was one. */
  let before: { status: string } | null = null;
  try {
    if (!againKey) mine = await prisma.idempotencyRecord.create(claim(cacheKey));
    else {
      const claimed = await prisma.$transaction(async (tx) => {
        const since = { gte: new Date(Date.now() - STILL_SENDING_MS) };
        // Locks the first delivery, so that of two people sending again at once
        // the second sees the other's.
        const { count } = await tx.idempotencyRecord.updateMany({ where: { cacheKey }, data: { key: reportId } });
        const root = count > 0 ? await tx.idempotencyRecord.findUnique({ where: { cacheKey } }) : null;
        if (!root) await tx.idempotencyRecord.create(claim(cacheKey));
        else if (
          await tx.idempotencyRecord.findFirst({
            where: {
              scope: SCOPE, key: reportId, status: "PENDING", createdAt: since,
              cacheKey: { startsWith: cacheKey },
            },
            select: { id: true },
          })
        ) return null;
        before = root && { status: root.status };
        // From here on the latest delivery is the one nobody has an answer to.
        // A plain send must not answer with the one before it, which may be
        // what somebody removed there before sending the job again.
        if (root) await tx.idempotencyRecord.updateMany({ where: { cacheKey }, data: { status: "PENDING" } });
        return tx.idempotencyRecord.create(claim(againKey));
      });
      if (!claimed) return { state: "unconfirmed" };
      mine = claimed;
    }
  } catch (error) {
    if (!(error instanceof Prisma.PrismaClientKnownRequestError && error.code === "P2002")) throw error;
    const other = await find(againKey ?? cacheKey);
    return other ? answer(other) : { state: "unconfirmed" };
  }
  return {
    state: "send",
    // The report's own record then says what was delivered last.
    keep: async (result) => {
      await prisma.idempotencyRecord.updateMany({
        where: { OR: [{ id: mine.id }, { cacheKey }] },
        data: { status: "COMPLETE", fingerprint, responseBody: JSON.stringify({ ...result, company }) },
      });
    },
    // Nothing was made, so the delivery before is the latest once more.
    release: async () => {
      const own = { where: { id: mine.id, status: "PENDING" } };
      const root = { cacheKey, status: "PENDING" };
      if (!againKey) return void (await prisma.idempotencyRecord.deleteMany(own));
      const last = before;
      await prisma.$transaction(async (tx) => {
        await tx.idempotencyRecord.deleteMany(own);
        if (last) await tx.idempotencyRecord.updateMany({ where: root, data: { status: last.status } });
        else await tx.idempotencyRecord.deleteMany({ where: root });
      });
    },
  };
}

function earlier(record: Saved, fingerprint: string, company: string): DeliveryClaim {
  if (record.status !== "COMPLETE") return { state: "unconfirmed" };
  const { company: sentTo, ...result } = JSON.parse(record.responseBody ?? "{}") as Delivered & { company?: string };
  if (sentTo !== company) return { state: "elsewhere", result };
  return { state: "sent", result, changed: record.fingerprint !== fingerprint };
}
