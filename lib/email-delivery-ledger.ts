import { createHash, randomUUID } from "crypto";
import type { Prisma } from "@prisma/client";
import { prisma } from "@/lib/prisma";
import { canonicalEmail } from "@/lib/email-identity";
import { hasProviderReceipt } from "@/lib/email-retry";
import {
  EmailDeliveryNotAttempted,
  EmailDeliveryRejected,
} from "@/lib/email-delivery-errors";

export const EMAIL_DELIVERY_LEASE_MS = 2 * 60 * 1000;

export class EmailDeliveryPending extends Error {
  constructor(public readonly state: "PENDING" | "AMBIGUOUS") {
    super(`Email delivery is ${state.toLowerCase()}; automatic resend refused`);
  }
}

function receiptId(value: unknown): string | null {
  if (typeof value === "string") return value.trim() || null;
  if (!value || typeof value !== "object") return null;
  const id = (value as { data?: { id?: unknown } }).data?.id;
  return typeof id === "string" ? id.trim() || null : null;
}

function providerName(value: unknown): string | null {
  if (!value || typeof value !== "object") return null;
  const provider = (value as { provider?: unknown }).provider;
  return typeof provider === "string" ? provider.trim() || null : null;
}

function isUnique(error: unknown): boolean {
  return (
    !!error &&
    typeof error === "object" &&
    "code" in error &&
    (error as { code?: string }).code === "P2002"
  );
}

/**
 * The durable identity of one message to one address. It binds the kind and the
 * address, so callers cannot reuse a receipt for a different message by
 * supplying the same payloadIdentity string.
 */
function identityHash(
  idempotencyKey: string,
  kind: string,
  to: string,
  payloadIdentity: string,
): string {
  return createHash("sha256")
    .update(JSON.stringify([idempotencyKey, kind, to, payloadIdentity]))
    .digest("hex");
}

/**
 * RA-8708: whether a ledger row was written for this payloadIdentity at the
 * address it holds. The row keeps only a hash of the identity, so this is how a
 * later reader proves which account a row belongs to.
 */
export function ledgerRowIsFor(
  row: {
    idempotencyKey: string;
    kind: string;
    recipient: string;
    payloadHash: string;
  },
  payloadIdentity: string,
): boolean {
  return (
    row.payloadHash ===
    identityHash(row.idempotencyKey, row.kind, row.recipient, payloadIdentity)
  );
}

/**
 * RA-8705: records that a message is owed, as a row proven not sent, so that it
 * is still on file if nothing ever starts the send. Pass the client of the
 * transaction that makes the change the message is about. deliverEmailOnce then
 * claims the row as it claims any refused one. An existing row is left alone.
 */
export async function queueEmailDelivery(
  {
    idempotencyKey,
    kind,
    recipient,
    payloadIdentity,
  }: {
    idempotencyKey: string;
    kind: string;
    recipient: string;
    payloadIdentity: string;
  },
  db: Pick<Prisma.TransactionClient, "outboundEmailDelivery">,
): Promise<void> {
  const to = canonicalEmail(recipient);
  await db.outboundEmailDelivery.upsert({
    where: { idempotencyKey },
    update: {},
    create: {
      idempotencyKey,
      kind,
      recipient: to,
      status: "FAILED",
      payloadHash: identityHash(idempotencyKey, kind, to, payloadIdentity),
      attemptCount: 0,
      lastError: "Not attempted yet",
    },
    select: { id: true },
  });
}

/**
 * Claims one stable message identity before provider I/O. Any exception after
 * the provider call is conservatively AMBIGUOUS, never blindly retried.
 */
export async function deliverEmailOnce<T>({
  idempotencyKey,
  kind,
  recipient,
  payloadIdentity,
  recipientMayChange = false,
  send,
}: {
  idempotencyKey: string;
  kind: string;
  recipient: string;
  payloadIdentity: string;
  /**
   * RA-8705: set only when the message belongs to an account rather than to an
   * address, so payloadIdentity names the account. A delivery proven not sent
   * may then go to the account's corrected address; one that was sent, or may
   * have been, is still never sent again. Off by default: for an invitation or
   * a sign-in link the address IS the identity.
   */
  recipientMayChange?: boolean;
  send: () => Promise<T>;
}): Promise<{ messageId: string; replayed: boolean; result?: T }> {
  const ledger = (prisma as any).outboundEmailDelivery;
  const canonicalRecipient = canonicalEmail(recipient);
  const hashFor = (to: string) =>
    identityHash(idempotencyKey, kind, to, payloadIdentity);
  const payloadHash = hashFor(canonicalRecipient);
  const leaseOwner = randomUUID();
  const leaseExpiresAt = new Date(Date.now() + EMAIL_DELIVERY_LEASE_MS);

  try {
    await ledger.create({
      data: {
        idempotencyKey,
        kind,
        recipient: canonicalRecipient,
        status: "PENDING",
        payloadHash,
        attemptCount: 1,
        leaseOwner,
        leaseExpiresAt,
      },
    });
  } catch (error) {
    if (!isUnique(error)) throw error;
    const existing = await ledger.findUnique({ where: { idempotencyKey } });
    // The stored hash is recomputed with the stored address, so a match proves
    // the address is the only thing that differs.
    const sameMessage =
      existing &&
      (existing.payloadHash === payloadHash ||
        (recipientMayChange &&
          typeof existing.recipient === "string" &&
          existing.payloadHash === hashFor(existing.recipient)));
    if (!sameMessage) {
      throw new Error(
        "Outbound email idempotency key conflicts with another payload",
      );
    }
    if (existing.status === "SENT" && existing.providerMessageId) {
      return { messageId: existing.providerMessageId, replayed: true };
    }
    if (existing.status === "PENDING") {
      const stale =
        !existing.leaseExpiresAt ||
        new Date(existing.leaseExpiresAt).getTime() <= Date.now();
      if (stale) {
        await ledger.updateMany({
          where: {
            idempotencyKey,
            status: "PENDING",
            payloadHash: existing.payloadHash,
            leaseOwner: existing.leaseOwner ?? null,
          },
          data: {
            status: "AMBIGUOUS",
            leaseOwner: null,
            leaseExpiresAt: null,
            lastError:
              "Delivery worker lease expired before a durable outcome was recorded",
          },
        });
        throw new EmailDeliveryPending("AMBIGUOUS");
      }
      throw new EmailDeliveryPending("PENDING");
    }
    if (existing.status === "FAILED") {
      const reclaimed = await ledger.updateMany({
        where: {
          idempotencyKey,
          status: "FAILED",
          payloadHash: existing.payloadHash,
          // Settled by a person or by the retry job, perhaps since it was read.
          resolvedAt: null,
        },
        data: {
          status: "PENDING",
          ...(existing.payloadHash === payloadHash
            ? {}
            : { recipient: canonicalRecipient, payloadHash }),
          attemptCount: { increment: 1 },
          lastError: null,
          leaseOwner,
          leaseExpiresAt,
        },
      });
      if (reclaimed.count === 1) {
        // This caller now owns the retry; continue to provider I/O below.
      } else {
        throw new EmailDeliveryPending("PENDING");
      }
    } else {
      throw new EmailDeliveryPending("AMBIGUOUS");
    }
  }

  try {
    const result = await send();
    if (!hasProviderReceipt(result)) {
      throw new Error("Email provider returned no confirmed message ID");
    }
    const messageId = receiptId(result);
    if (!messageId) throw new Error("Email receipt could not be normalised");
    const provider = providerName(result);
    const finalised = await ledger.updateMany({
      where: { idempotencyKey, status: "PENDING", payloadHash, leaseOwner },
      data: {
        status: "SENT",
        provider,
        providerMessageId: messageId,
        lastError: null,
        leaseOwner: null,
        leaseExpiresAt: null,
      },
    });
    if (finalised.count !== 1) {
      throw new Error(
        "Provider accepted email but delivery ownership could not be finalised",
      );
    }
    return { messageId, replayed: false, result };
  } catch (error) {
    if (
      error instanceof EmailDeliveryNotAttempted ||
      error instanceof EmailDeliveryRejected
    ) {
      await ledger.updateMany({
        where: { idempotencyKey, status: "PENDING", payloadHash, leaseOwner },
        data: {
          status: "FAILED",
          lastError: error.message.slice(0, 500),
          leaseOwner: null,
          leaseExpiresAt: null,
        },
      });
      throw error;
    }
    await ledger
      .updateMany({
        where: { idempotencyKey, status: "PENDING", payloadHash, leaseOwner },
        data: {
          status: "AMBIGUOUS",
          leaseOwner: null,
          leaseExpiresAt: null,
          lastError:
            error instanceof Error ? error.message.slice(0, 500) : "unknown",
        },
      })
      .catch(() => {});
    throw new EmailDeliveryPending("AMBIGUOUS");
  }
}
