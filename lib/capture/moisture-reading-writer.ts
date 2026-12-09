import type { Prisma } from "@prisma/client";
import { completeIdempotentSuccessInTransaction } from "@/lib/idempotency";

/**
 * RA-8940: writes a moisture reading and its audit row for the moisture
 * create route (POST /api/inspections/[id]/moisture).
 *
 * The reading, its audit row and (when the request carried an
 * Idempotency-Key) the cached success reply commit in one transaction. Before
 * this, the reading and the audit row were two separate writes: a failed audit
 * write returned 5xx, withIdempotency cleared the key, and the client's retry
 * wrote a second reading into the drying trend.
 *
 * Call it inside the caller's `prisma.$transaction`. A new path that saves a
 * single reading from the field (the voice parser, glasses plan A2) should
 * call it too rather than write the two rows itself. Other existing writers
 * (evidence linking, draft snapshot, seeding) are unchanged. Validation stays
 * with the caller.
 */

export class IdempotencyReservationLostError extends Error {
  constructor() {
    super("The idempotency reservation expired before the reading was saved");
    this.name = "IdempotencyReservationLostError";
  }
}

export interface MoistureReadingIdempotency {
  scope: string;
  key: string;
  method: string;
  path: string;
  rawBody: string;
}

export interface CreateMoistureReadingInput {
  inspectionId: string;
  userId: string;
  /** Validated create data, built by the caller. */
  data: Record<string, unknown>;
  /** Present when the request carried an Idempotency-Key. */
  idempotency: MoistureReadingIdempotency | null;
}

/** Status the moisture create route answers with; a replay returns the same. */
export const MOISTURE_CREATED_STATUS = 201;

export async function createMoistureReadingInTransaction(
  tx: Prisma.TransactionClient,
  { inspectionId, userId, data, idempotency }: CreateMoistureReadingInput,
) {
  // `data` is built field by field by the route; the typed create input does
  // not accept a plain record, which the route already worked around.
  const moistureReading = await (tx.moistureReading.create as any)({ data });

  await tx.auditLog.create({
    data: {
      inspectionId,
      action: "Moisture reading added",
      entityType: "MoistureReading",
      entityId: moistureReading.id,
      userId,
      changes: JSON.stringify({
        location: moistureReading.location,
        surfaceType: moistureReading.surfaceType,
        moistureLevel: moistureReading.moistureLevel,
        isBaseline: moistureReading.isBaseline,
        isMonitoringPoint: moistureReading.isMonitoringPoint,
      }),
    },
  });

  if (idempotency) {
    const completed = await completeIdempotentSuccessInTransaction({
      tx,
      ...idempotency,
      responseBody: JSON.stringify({ moistureReading }),
      responseStatus: MOISTURE_CREATED_STATUS,
    });
    // Thrown inside the transaction so the reading rolls back with it.
    if (!completed) throw new IdempotencyReservationLostError();
  }

  return moistureReading;
}
