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
  /** Being sent now, or sent without a readable answer. */
  | { state: "unconfirmed" };

export async function claimDelivery(
  integrationId: string,
  reportId: string,
  payload: unknown,
  sendAgain = false,
): Promise<DeliveryClaim> {
  const cacheKey = `${SCOPE}:${integrationId}:${reportId}`;
  const fingerprint = createHash("sha256").update(JSON.stringify(payload)).digest("hex");
  const before = await prisma.idempotencyRecord.findUnique({ where: { cacheKey } });
  if (before && !sendAgain) return earlier(before, fingerprint);
  if (before?.status === "PENDING" && Date.now() - before.createdAt.getTime() < STILL_SENDING_MS) {
    return { state: "unconfirmed" };
  }
  // Only the delivery that was read is replaced, so that two people asking to
  // send again don't both do it.
  if (before) {
    const { count } = await prisma.idempotencyRecord.deleteMany({
      where: { id: before.id, updatedAt: before.updatedAt },
    });
    if (count === 0) return { state: "unconfirmed" };
  }

  let id: string;
  try {
    ({ id } = await prisma.idempotencyRecord.create({
      data: { cacheKey, scope: SCOPE, key: reportId, fingerprint, expiresAt: KEEP_UNTIL },
      select: { id: true },
    }));
  } catch (error) {
    if (!(error instanceof Prisma.PrismaClientKnownRequestError && error.code === "P2002")) throw error;
    const other = await prisma.idempotencyRecord.findUnique({ where: { cacheKey } });
    return other ? earlier(other, fingerprint) : { state: "unconfirmed" };
  }
  return {
    state: "send",
    keep: async (result) => {
      await prisma.idempotencyRecord.updateMany({
        where: { id },
        data: { status: "COMPLETE", responseBody: JSON.stringify(result) },
      });
    },
    release: async () => {
      await prisma.idempotencyRecord.deleteMany({ where: { id, status: "PENDING" } });
    },
  };
}

function earlier(
  record: { status: string; responseBody: string | null; fingerprint: string },
  fingerprint: string,
): DeliveryClaim {
  if (record.status !== "COMPLETE") return { state: "unconfirmed" };
  return {
    state: "sent",
    result: JSON.parse(record.responseBody ?? "{}") as Delivered,
    changed: record.fingerprint !== fingerprint,
  };
}
