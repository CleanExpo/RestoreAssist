/**
 * The one write path that binds a stored floor-plan image to a sketch floor as
 * its reference underlay, with rights custody and an audit row. Called inside
 * `writeWithinInspectionScope` by every import route (staff upload, and a
 * homeowner-supplied plan), so custody is recorded the same way for both.
 */

import type { Prisma } from "@prisma/client";
import type { PreparedUnderlay } from "@/lib/sketch/server-underlay-import";
import type {
  UnderlayAttestationRecord,
  UnderlaySource,
} from "@/lib/sketch/underlay-attestation";

export interface RecordUnderlayInput {
  inspectionId: string;
  floorNumber: number;
  childInspectionFilter: Prisma.InspectionWhereInput | undefined;
  storagePath: string;
  prepared: Pick<
    PreparedUnderlay,
    "contentSha256" | "mimeType" | "sourceSizeBytes" | "bytes"
  >;
  record: UnderlayAttestationRecord;
  source: UnderlaySource;
  sourcePageUrl: string | null;
  sourceImageUrl: string | null;
  userId: string;
  now: Date;
  auditChanges: Record<string, unknown>;
  /** Extra custody detail, e.g. the homeowner's recorded consent. */
  verificationJson?: Prisma.InputJsonValue;
}

export async function recordUnderlayReference(
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  tx: any,
  input: RecordUnderlayInput,
): Promise<{ sketchId: string; referenceId: string }> {
  const { inspectionId, floorNumber, storagePath, prepared, record } = input;
  let sketch = await tx.claimSketch.findFirst({
    where: { inspectionId, floorNumber },
    select: { id: true },
  });
  if (sketch) {
    sketch = await tx.claimSketch.update({
      // D-028: re-check the caller's reach inside the write itself.
      where: {
        id: sketch.id,
        ...(input.childInspectionFilter && {
          inspection: input.childInspectionFilter,
        }),
      },
      data: {
        backgroundImageUrl: `storage://sketch-media/${storagePath}`,
        captureAdapter: "underlay_import",
      },
      select: { id: true },
    });
  } else {
    sketch = await tx.claimSketch.create({
      data: {
        inspectionId,
        floorNumber,
        floorLabel:
          floorNumber === 0 ? "Ground Floor" : `Floor ${floorNumber + 1}`,
        backgroundImageUrl: `storage://sketch-media/${storagePath}`,
        captureAdapter: "underlay_import",
      },
      select: { id: true },
    });
  }

  await tx.sketchUnderlayReference.updateMany({
    where: { inspectionId, floorNumber, replacedAt: null, removedAt: null },
    data: { replacedAt: input.now },
  });
  const reference = await tx.sketchUnderlayReference.create({
    data: {
      inspectionId,
      sketchId: sketch.id,
      floorNumber,
      storagePath,
      sourceType: input.source,
      sourcePageUrl: input.sourcePageUrl,
      sourceImageUrl: input.sourceImageUrl,
      contentSha256: prepared.contentSha256,
      mimeType: prepared.mimeType,
      sourceSizeBytes: prepared.sourceSizeBytes,
      storedSizeBytes: prepared.bytes.length,
      attestationVersion: record.version,
      attestationStatement: record.statement,
      holdsRights: true,
      compliesWithSourceTerms: true,
      attestedByUserId: input.userId,
      attestedAt: new Date(record.attestedAt),
      ...(input.verificationJson !== undefined && {
        verificationJson: input.verificationJson,
      }),
    },
    select: { id: true },
  });
  await tx.auditLog.create({
    data: {
      inspectionId,
      action: "Reference floor plan imported",
      entityType: "SketchUnderlayReference",
      entityId: reference.id,
      userId: input.userId,
      changes: JSON.stringify(input.auditChanges),
    },
  });
  return { sketchId: sketch.id, referenceId: reference.id };
}
