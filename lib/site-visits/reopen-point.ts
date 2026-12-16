import type { Prisma } from "@prisma/client";

// Called after successful invalidation while the inspection row is locked.
export async function reopenPointAfterInvalidation(
  tx: Prisma.TransactionClient,
  inspectionId: string,
  readingId: string,
  userId: string,
  now: Date,
) {
  const reading = await tx.moistureReading.findFirst({
    where: { id: readingId, inspectionId },
    select: { pointId: true },
  });
  const pointId = reading?.pointId;
  if (!pointId) return;

  const reopened = await tx.moisturePoint.updateMany({
    where: { id: pointId, inspectionId, status: "STOPPED" },
    data: { status: "ACTIVE", closedInVisitId: null },
  });
  if (!reopened.count) return;

  await tx.siteVisitPointOutcome.updateMany({
    where: { pointId, outcome: "DRY_STOPPED", clearedAt: null, siteVisit: { submittedAt: null } },
    data: { clearedAt: now },
  });
  await tx.auditLog.create({
    data: {
      inspectionId,
      action: "Monitoring point reopened: its reading was invalidated",
      entityType: "MoisturePoint",
      entityId: pointId,
      userId,
      changes: JSON.stringify({ readingId }),
    },
  });
}
