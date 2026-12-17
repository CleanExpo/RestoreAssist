import { NextRequest, NextResponse } from "next/server";
import { getServerSession } from "next-auth";
import { z } from "zod";
import { authOptions } from "@/lib/auth";
import { apiError, fromException } from "@/lib/api-errors";
import { resolveInspectionWrite } from "@/lib/auth/assert-tenancy";
import { prisma } from "@/lib/prisma";
import { notifyClientDryingChange } from "@/lib/pulse/notify-client-change";
import { sanitizeString } from "@/lib/sanitize";
import { parseInspectionDate } from "@/lib/parse-date";
import { deriveAreaColumns } from "@/lib/units";
import {
  MANUAL_OVERRIDE_JUSTIFICATION,
  MANUAL_OVERRIDE_REFERENCE,
} from "@/lib/nir-classification-engine";
import { persistInspectionClassification } from "@/lib/nir-classification-persist";
import {
  droppedRowIds,
  unclaimedRowIds,
} from "@/lib/inspections/draft-snapshot-rows";
import {
  SignedRowError,
  changedSignedFields,
  isSignedRow,
  withoutSignedFields,
} from "@/lib/evidence/signed-row-guard";

const rowIdSchema = z.string().regex(/^[A-Za-z0-9_-]{8,64}$/);

const environmentalSchema = z.object({
  id: rowIdSchema.optional(),
  ambientTemperature: z.number().finite().min(-20).max(55),
  humidityLevel: z.number().finite().min(0).max(100),
  dewPoint: z.number().finite().nullable().optional(),
  airCirculation: z.boolean(),
  weatherConditions: z.string().max(200).optional(),
});

const moistureSchema = z.object({
  id: rowIdSchema.optional(),
  location: z.string().trim().min(1).max(200),
  surfaceType: z.string().trim().min(1).max(100),
  moistureLevel: z.number().finite().min(0).max(100),
  depth: z.string().trim().min(1).max(50),
  mapX: z.number().finite().min(0).max(1).nullable().optional(),
  mapY: z.number().finite().min(0).max(1).nullable().optional(),
  sketchRoomId: z.string().trim().min(1).max(200).nullable().optional(),
  isBaseline: z.boolean().optional(),
  isMonitoringPoint: z.boolean().optional(),
});

/** Metres. Out-of-range / non-numeric values store nothing (do not fail the save). */
function coerceRoomHeightMetres(value: unknown): number | null {
  if (typeof value !== "number" || !Number.isFinite(value)) return null;
  if (value < 0 || value > 20) return null;
  return value;
}

const affectedAreaSchema = z.object({
  id: z.string().regex(/^[A-Za-z0-9_-]{8,64}$/).optional(),
  roomZoneId: z.string().trim().min(1).max(200),
  affectedAreaSqm: z.number().finite().min(0).max(9_290),
  waterSource: z.string().trim().min(1).max(100),
  timeSinceLoss: z.number().finite().min(0).nullable().optional(),
  description: z.string().max(2000).nullable().optional(),
  height: z.preprocess(
    (value) => value === undefined ? undefined : coerceRoomHeightMetres(value),
    z.number().nullable().optional(),
  ),
});

const scopeItemSchema = z.object({
  // RA-8756: a stored line's id, or a fresh client UUID for a newly ticked
  // line. Optional only so an older form gets the named 409 below, not a 400.
  id: rowIdSchema.optional(),
  itemType: z.string().trim().min(1).max(100),
  description: z.string().trim().min(1).max(2000),
  // Absent on a kept line leaves its stored specification alone.
  specification: z.string().max(2000).nullable().optional(),
});

const snapshotSchema = z.object({
  lossDescription: z.string().max(2000).optional(),
  inspectionDate: z.string().nullable().optional(),
  technicianName: z.string().max(200).optional(),
  environmentalData: environmentalSchema.nullable(),
  moistureReadings: z.array(moistureSchema).max(500),
  // The rows this form loaded or has since saved (B23, RA-8756). A save
  // deletes only these, so a row written on another screen is never erased.
  // A list the client does not name deletes nothing.
  baseIds: z
    .object({
      moistureReadings: z.array(rowIdSchema).max(1000),
      environmentalData: z.array(rowIdSchema).max(1000).optional(),
      affectedAreas: z.array(rowIdSchema).max(1000).optional(),
      scopeItems: z.array(rowIdSchema).max(1000).optional(),
    })
    .optional(),
  affectedAreas: z.array(affectedAreaSchema).max(100),
  scopeItems: z.array(scopeItemSchema).max(200),
  manualClassification: z
    .object({
      category: z.enum(["1", "2", "3"]),
      class: z.enum(["1", "2", "3", "4"]),
    })
    .nullable()
    .optional(),
});

const clientAreaUuidV4 = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

class AreaIdCollisionError extends Error {}
class ReadingIdCollisionError extends Error {}
class ReadingChangedError extends Error {}
class RowChangedError extends Error {}
class ScopeIdCollisionError extends Error {}
class InspectionNotDraftError extends Error {}

/**
 * RA-8388: the named refusal for a save that would edit or remove a signed
 * reading. 409, like this route's other "reload and try again" answers, and
 * nothing has been written when it is returned.
 *
 * It has its own code because it is NOT one of those answers: reloading and
 * saving the same thing again is refused again. `fields` names the row and
 * the columns, and the message (worded in signed-row-guard.ts, never here)
 * names the reading by its location and stored value.
 *
 * Every refusal is logged once under a fixed tag, with ids only, so a job
 * stuck in this refusal can be found by search before the technician rings.
 */
function signedRowRefused(
  request: NextRequest,
  error: SignedRowError,
  context: { inspectionId: string; userId: string },
) {
  console.warn("[draft-snapshot] signed-row-refused", {
    inspectionId: context.inspectionId,
    rowId: error.rowId,
    table: error.table,
    action: error.action,
    fields: error.fields,
    userId: context.userId,
  });
  return apiError(request, {
    code: "SIGNED_ROW_REFUSED",
    message: error.message,
    status: 409,
    fields: error.refusalFields(),
  });
}

/** A client UUID that collides with a stored row is refused, never merged. */
async function createOrCollide<T>(create: () => Promise<T>): Promise<T> {
  try {
    return await create();
  } catch (error) {
    if (error && typeof error === "object" && "code" in error && error.code === "P2002") {
      throw new ReadingIdCollisionError();
    }
    throw error;
  }
}

const categoryMap = {
  "1": "CAT_1",
  "2": "CAT_2",
  "3": "CAT_3",
} as const;

const classMap = {
  "1": "CLASS_1",
  "2": "CLASS_2",
  "3": "CLASS_3",
  "4": "CLASS_4",
} as const;

/**
 * Replace the editable child data for a DRAFT inspection in one transaction.
 * Draft saves are snapshots, not time-series capture events: repeating the
 * same save must not append duplicate moisture, area, environmental, or scope
 * rows. Once submitted, the dedicated capture routes retain their append-only
 * monitoring semantics.
 */
export async function PUT(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> },
) {
  const session = await getServerSession(authOptions);
  if (!session?.user?.id) {
    return apiError(request, {
      code: "UNAUTHORIZED",
      message: "Unauthorized",
      status: 401,
    });
  }

  const { id } = await params;
  const tenancy = await resolveInspectionWrite(session, id);
  if (!tenancy.ok) {
    // D-028: a snapshot save deletes rows (the readings, areas and scope
    // lines the form dropped, the classification choice), and deletes stay with the
    // owner's reach. The job's assigned technician is told so plainly; their
    // field edits go through the per-record routes. Anyone else gets the
    // opaque 404 below.
    // The assigned-technician test mirrors assertInspectionAssignedWrite: the
    // caller's organisation, read from the database, is non-empty and equal
    // to the job owner's, so a technician removed from the team gets 404.
    const callerOrg =
      tenancy.status === 404
        ? (
            await prisma.user.findUnique({
              where: { id: session.user.id },
              select: { organizationId: true },
            })
          )?.organizationId
        : null;
    if (
      callerOrg &&
      (await prisma.inspection.count({
        where: {
          id,
          technicianId: session.user.id,
          user: { organizationId: callerOrg },
        },
      })) > 0
    ) {
      return apiError(request, {
        code: "FORBIDDEN",
        message:
          "Saving the whole draft is for the job owner or a manager. Record field data on each screen instead.",
        status: 403,
      });
    }
    return apiError(request, {
      code: tenancy.status === 401 ? "UNAUTHORIZED" : "NOT_FOUND",
      message: tenancy.reason,
      status: tenancy.status,
    });
  }

  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return apiError(request, {
      code: "VALIDATION",
      message: "Invalid JSON body",
      status: 400,
    });
  }

  const parsed = snapshotSchema.safeParse(body);
  if (!parsed.success) {
    // Logged, because apiError reports nothing for a 4xx and this refusal
    // repeats on every retry: the same draft is refused again. Field paths
    // and zod issue codes only, never the issue message or anything that
    // was submitted. The list is capped so one large draft cannot write an
    // unbounded line; `issueCount` is the full number.
    const issues = parsed.error.issues;
    console.warn("[draft-snapshot] validation-refused", {
      inspectionId: id,
      issueCount: issues.length,
      issues: issues.slice(0, 20).map((issue) => ({
        path: issue.path.join("."),
        code: issue.code,
      })),
    });
    return apiError(request, {
      code: "VALIDATION",
      message: "Invalid inspection draft data",
      status: 400,
    });
  }

  try {
    const inspection = await prisma.inspection.findUnique({
      where: tenancy.data.inspectionWhere,
      select: { id: true, status: true },
    });
    if (!inspection) {
      return apiError(request, {
        code: "NOT_FOUND",
        message: "Inspection not found",
        status: 404,
      });
    }
    if (inspection.status !== "DRAFT") {
      return apiError(request, {
        code: "CONFLICT",
        message: "Only draft inspections can be synchronised",
        status: 409,
      });
    }

    const data = parsed.data;
    const inspectionDate = parseInspectionDate(data.inspectionDate);
    if (data.inspectionDate && !inspectionDate) {
      return apiError(request, {
        code: "VALIDATION",
        message: "Invalid inspectionDate",
        status: 400,
      });
    }

    // B23: a save that does not say which readings it loaded cannot tell a
    // removed reading from one captured on another screen since. Refuse it
    // rather than guess, and change nothing.
    if (!data.baseIds) {
      return apiError(request, {
        code: "CONFLICT",
        message: "This form is out of date. Reload the job, then save again.",
        status: 409,
      });
    }
    // RA-8756: an area or scope line without an id cannot be matched to a
    // stored row. Deleting nothing and creating it again would add a copy on
    // every save, so a form that sends one is out of date, as above.
    if (
      data.affectedAreas.some((area) => !area.id) ||
      data.scopeItems.some((item) => !item.id)
    ) {
      return apiError(request, {
        code: "CONFLICT",
        message: "This form is out of date. Reload the job, then save again.",
        status: 409,
      });
    }
    const readingIds = data.moistureReadings.flatMap((reading) =>
      reading.id ? [reading.id] : [],
    );
    if (new Set(readingIds).size !== readingIds.length) {
      return apiError(request, {
        code: "VALIDATION",
        message: "Duplicate moisture reading ID",
        status: 400,
      });
    }
    const environmentalId = data.environmentalData?.id;
    const [existingReadings, existingEnvironmental] = await Promise.all([
      readingIds.length > 0
        ? prisma.moistureReading.findMany({
          where: { id: { in: readingIds }, inspectionId: id },
          // RA-8388: the link and the signed columns, so a save that would
          // change a signed reading can be refused before anything is written.
          select: {
            id: true,
            evidenceItemId: true,
            location: true,
            surfaceType: true,
            moistureLevel: true,
            depth: true,
            // Return-visit round: a reading on a permanent monitoring point
            // belongs to that visit's round and is never edited here.
            pointId: true,
            isBaseline: true,
            isMonitoringPoint: true,
          },
          take: readingIds.length,
        })
        : [],
      environmentalId
        ? prisma.environmentalData.findMany({
          where: { id: environmentalId, inspectionId: id },
          select: {
            id: true,
            evidenceItemId: true,
            ambientTemperature: true,
            humidityLevel: true,
            location: true,
          },
          take: 1,
        })
        : [],
    ]);
    const retainedReadingIds = new Set(existingReadings.map((row) => row.id));
    const environmentalRetained = existingEnvironmental.length === 1;

    // RA-8388 AMENDMENT 05. A row with an evidence link was written from a
    // signed capture. This form cannot re-sign, so it may not change the
    // values the signature covers and may not remove the row. It is refused
    // BY NAME, before the transaction, and nothing is changed: silently
    // skipping the row would tell the technician a correction was saved when
    // it was not. A linked row sent back unchanged is fine, and its pin, room
    // and flags still save. The rule itself lives in
    // lib/evidence/signed-row-guard.ts, never here.
    const refusalContext = { inspectionId: id, userId: session.user.id };
    const signedReadingIds = new Set<string>();
    for (const stored of existingReadings) {
      if (!isSignedRow(stored)) continue;
      signedReadingIds.add(stored.id);
      const submitted = data.moistureReadings.find((r) => r.id === stored.id);
      if (!submitted) continue;
      const changed = changedSignedFields(
        "moistureReading",
        stored,
        {
          location: submitted.location,
          surfaceType: submitted.surfaceType,
          moistureLevel: submitted.moistureLevel,
          depth: submitted.depth,
        },
        {
          location: sanitizeString(submitted.location, 200),
          surfaceType: sanitizeString(submitted.surfaceType, 100),
          moistureLevel: submitted.moistureLevel,
          depth: sanitizeString(submitted.depth, 50),
        },
      );
      if (changed.length > 0) {
        return signedRowRefused(
          request,
          new SignedRowError({
            action: "edit",
            table: "moistureReading",
            rowId: stored.id,
            fields: changed,
            stored,
          }),
          refusalContext,
        );
      }
    }
    // Return-visit round: this form never changes or deletes a reading taken
    // on a permanent monitoring point; the visit's round owns its value and
    // its role. Where it sits on the plan is this form's to change.
    const pointReadingIds = new Set<string>();
    for (const stored of existingReadings) {
      if (!stored.pointId) continue;
      pointReadingIds.add(stored.id);
      const submitted = data.moistureReadings.find((r) => r.id === stored.id);
      if (!submitted) continue;
      // The round stores text as typed, while this form sanitises (encodes
      // "&" and quotes), so a value counts as unchanged when it matches the
      // stored text either as sent or as this form would store it.
      const same = (sent: string, kept: string, max: number) =>
        sent.trim() === kept.trim() || sanitizeString(sent, max) === kept;
      if (
        !same(submitted.location, stored.location, 200) ||
        !same(submitted.surfaceType, stored.surfaceType, 100) ||
        submitted.moistureLevel !== stored.moistureLevel ||
        !same(submitted.depth, stored.depth, 50) ||
        (submitted.isBaseline !== undefined && submitted.isBaseline !== stored.isBaseline) ||
        (submitted.isMonitoringPoint !== undefined && submitted.isMonitoringPoint !== stored.isMonitoringPoint)
      ) {
        return apiError(request, {
          code: "CONFLICT",
          message: `The reading at ${stored.location} was taken on a return visit. Change it in that visit's round.`,
          status: 409,
        });
      }
    }
    const signedEnvironmental =
      environmentalRetained && isSignedRow(existingEnvironmental[0]);
    if (signedEnvironmental && data.environmentalData) {
      const changed = changedSignedFields(
        "environmentalData",
        existingEnvironmental[0],
        {
          ambientTemperature: data.environmentalData.ambientTemperature,
          humidityLevel: data.environmentalData.humidityLevel,
        },
      );
      if (changed.length > 0) {
        return signedRowRefused(
          request,
          new SignedRowError({
            action: "edit",
            table: "environmentalData",
            rowId: existingEnvironmental[0].id,
            fields: changed,
            stored: existingEnvironmental[0],
          }),
          refusalContext,
        );
      }
    }
    // Rows the form loaded and no longer sends would be deleted below. Asked
    // only when there is such a row, so a save that removes nothing costs no
    // extra query. RA-8756: every list uses the one rule in droppedRowIds.
    const droppedReadingIds = droppedRowIds(
      data.baseIds.moistureReadings,
      readingIds,
    );
    const droppedEnvironmentalIds = droppedRowIds(
      data.baseIds.environmentalData,
      environmentalId ? [environmentalId] : [],
    );
    const [signedDroppedReading, signedDroppedEnvironmental] =
      await Promise.all([
        droppedReadingIds.length > 0
          ? prisma.moistureReading.findFirst({
            where: {
              inspectionId: id,
              id: { in: droppedReadingIds },
              evidenceItemId: { not: null },
            },
            // The location and value, so the refusal can say which reading.
            select: { id: true, location: true, moistureLevel: true },
          })
          : null,
        droppedEnvironmentalIds.length > 0
          ? prisma.environmentalData.findFirst({
            where: {
              inspectionId: id,
              id: { in: droppedEnvironmentalIds },
              evidenceItemId: { not: null },
            },
            select: {
              id: true,
              ambientTemperature: true,
              humidityLevel: true,
              location: true,
            },
          })
          : null,
      ]);
    if (signedDroppedReading) {
      return signedRowRefused(
        request,
        new SignedRowError({
          action: "delete",
          table: "moistureReading",
          rowId: signedDroppedReading.id,
          stored: signedDroppedReading,
        }),
        refusalContext,
      );
    }
    if (signedDroppedEnvironmental) {
      return signedRowRefused(
        request,
        new SignedRowError({
          action: "delete",
          table: "environmentalData",
          rowId: signedDroppedEnvironmental.id,
          stored: signedDroppedEnvironmental,
        }),
        refusalContext,
      );
    }
    const pointDroppedReading =
      droppedReadingIds.length > 0
        ? await prisma.moistureReading.findFirst({
          where: { inspectionId: id, id: { in: droppedReadingIds }, pointId: { not: null } },
          select: { location: true },
        })
        : null;
    if (pointDroppedReading) {
      return apiError(request, {
        code: "CONFLICT",
        message: `The reading at ${pointDroppedReading.location} was taken on a return visit and can't be removed here.`,
        status: 409,
      });
    }
    // An ID this job does not hold must be a fresh client UUID: never let a
    // save claim, probe or overwrite a row by guessing its stored ID.
    if (
      readingIds.some((readingId) =>
        !retainedReadingIds.has(readingId) && !clientAreaUuidV4.test(readingId)
      ) ||
      (environmentalId && !environmentalRetained && !clientAreaUuidV4.test(environmentalId))
    ) {
      return apiError(request, {
        code: "VALIDATION",
        message: "Invalid reading ID",
        status: 422,
      });
    }

    // A new NIR row carries a UUID; a resumed row carries its stored cuid.
    // Look up only this inspection's rows, never probing whether an ID exists
    // on another tenant. A row without an id was refused above (RA-8756).
    const areaIds = data.affectedAreas.flatMap((area) =>
      area.id ? [area.id] : [],
    );
    if (new Set(areaIds).size !== areaIds.length) {
      return apiError(request, {
        code: "VALIDATION",
        message: "Duplicate affected area ID",
        status: 400,
      });
    }
    const existingAreas = areaIds.length > 0
      ? await prisma.affectedArea.findMany({
        where: { id: { in: areaIds }, inspectionId: id },
        select: { id: true },
        take: areaIds.length,
      })
      : [];
    const retainedAreaIds = new Set(existingAreas.map((area) => area.id));
    if (areaIds.some((areaId) =>
      !retainedAreaIds.has(areaId) && !clientAreaUuidV4.test(areaId)
    )) {
        return apiError(request, {
          code: "VALIDATION",
          message: "Invalid affected area ID",
          status: 422,
        });
    }

    // RA-8756: scope lines reconcile by id, as areas do. A kept line is
    // updated in place, so the quantity, unit, rate, clause, justification,
    // Xero code and room links other screens set on it are never rewritten.
    const scopeIds = data.scopeItems.flatMap((item) => (item.id ? [item.id] : []));
    if (new Set(scopeIds).size !== scopeIds.length) {
      return apiError(request, {
        code: "VALIDATION",
        message: "Duplicate scope item ID",
        status: 400,
      });
    }
    const existingScopeItems = scopeIds.length > 0
      ? await prisma.scopeItem.findMany({
        where: { id: { in: scopeIds }, inspectionId: id },
        select: { id: true },
        take: scopeIds.length,
      })
      : [];
    const retainedScopeIds = new Set(existingScopeItems.map((item) => item.id));
    if (scopeIds.some((scopeId) =>
      !retainedScopeIds.has(scopeId) && !clientAreaUuidV4.test(scopeId)
    )) {
      return apiError(request, {
        code: "VALIDATION",
        message: "Invalid scope item ID",
        status: 422,
      });
    }
    const droppedAreaIds = droppedRowIds(data.baseIds.affectedAreas, areaIds);
    const droppedScopeIds = droppedRowIds(data.baseIds.scopeItems, scopeIds);
    // RA-8756: the same rule bounds writes. A stored row this save holds but
    // never named as loaded is not the form's to change, in any list.
    if (
      [
        unclaimedRowIds(data.baseIds.moistureReadings, [...retainedReadingIds]),
        unclaimedRowIds(
          data.baseIds.environmentalData,
          environmentalRetained ? [existingEnvironmental[0].id] : [],
        ),
        unclaimedRowIds(data.baseIds.affectedAreas, [...retainedAreaIds]),
        unclaimedRowIds(data.baseIds.scopeItems, [...retainedScopeIds]),
      ].some((unclaimed) => unclaimed.length > 0)
    ) {
      return apiError(request, {
        code: "CONFLICT",
        message: "This form is out of date. Reload the job, then save again.",
        status: 409,
      });
    }

    const requestedRoomIds = [
      ...new Set(
        data.moistureReadings
          .map((reading) => reading.sketchRoomId)
          .filter((roomId): roomId is string => Boolean(roomId)),
      ),
    ];
    // Existing links to a detached room on THIS job must still save: sketch
    // save detaches rather than deletes rooms that hold moisture readings.
    // New room picks go through POST /moisture, which still requires
    // detachedAt: null. Tenancy is sketch.inspectionId === this job.
    if (requestedRoomIds.length > 0) {
      const rooms = await prisma.sketchRoom.findMany({
        where: {
          id: { in: requestedRoomIds },
          sketch: { inspectionId: id },
        },
        select: { id: true },
        take: requestedRoomIds.length,
      });
      if (rooms.length !== requestedRoomIds.length) {
        return apiError(request, {
          code: "VALIDATION",
          message: "The selected room does not belong to this job.",
          status: 422,
        });
      }
    }

    const affectedAreas = data.affectedAreas.map((area) => {
      const columns = deriveAreaColumns({
        affectedAreaSqm: area.affectedAreaSqm,
      });
      if (!columns) throw new Error("Invalid affected area dimensions");
      return {
        ...(area.id && { id: area.id }),
        inspectionId: id,
        roomZoneId: sanitizeString(area.roomZoneId, 200),
        affectedAreaSqm: columns.affectedAreaSqm,
        affectedSquareFootage: columns.affectedSquareFootage,
        waterSource: sanitizeString(area.waterSource, 100),
        timeSinceLoss: area.timeSinceLoss ?? null,
        ...(area.description !== undefined && {
          description: area.description
            ? sanitizeString(area.description, 2000)
            : null,
        }),
        ...(area.height !== undefined && { height: area.height }),
      };
    });

    await prisma.$transaction(async (tx) => {
      // Re-check DRAFT inside the transaction, as submit's CAS does. The read
      // above can be stale: a submit that commits between it and here must
      // stop this save before any child row below is deleted.
      const parent = await tx.inspection.updateMany({
        where: { ...tenancy.data.inspectionManyWhere, status: "DRAFT" },
        data: {
          ...(data.inspectionDate !== undefined && { inspectionDate }),
          lossDescription: data.lossDescription
            ? sanitizeString(data.lossDescription, 2000)
            : null,
          // Absent (an older client) leaves the stored name alone.
          ...(data.technicianName !== undefined && {
            technicianName: data.technicianName
              ? sanitizeString(data.technicianName, 200)
              : null,
          }),
        },
      });
      if (parent.count !== 1) throw new InspectionNotDraftError();

      // B23, RA-8756: delete only rows this form loaded or saved and no
      // longer holds, in every list. A row written elsewhere after the form
      // loaded (a reading, an area, a scope line from the Scope screen, the
      // equipment calculator or AI scope) is not in baseIds, so it survives
      // with every field. Each delete is bounded by an explicit id list.
      await tx.environmentalData.deleteMany({
        where: {
          inspectionId: id,
          id: { in: droppedEnvironmentalIds },
          // RA-8388: a signed row is never deleted by this form. The check
          // before the transaction refuses by name; this makes it impossible
          // rather than merely checked.
          evidenceItemId: null,
        },
      });
      await tx.moistureReading.deleteMany({
        where: {
          inspectionId: id,
          id: { in: droppedReadingIds },
          evidenceItemId: null,
          // Return-visit round: never a point's reading (refused above too).
          pointId: null,
        },
      });
      // Kept areas are updated in place below, which retains roomId, photos,
      // classification and other metadata that this NIR form never edits.
      await tx.affectedArea.deleteMany({
        where: { inspectionId: id, id: { in: droppedAreaIds } },
      });
      await tx.scopeItem.deleteMany({
        where: { inspectionId: id, id: { in: droppedScopeIds } },
      });

      if (data.environmentalData) {
        const { id: _environmentalId, ...environmental } = data.environmentalData;
        const environmentalValues = {
          ambientTemperature: environmental.ambientTemperature,
          humidityLevel: environmental.humidityLevel,
          dewPoint: environmental.dewPoint ?? null,
          airCirculation: environmental.airCirculation,
          weatherConditions: environmental.weatherConditions
            ? sanitizeString(environmental.weatherConditions, 200)
            : null,
        };
        if (environmentalRetained) {
          const updated = await tx.environmentalData.updateMany({
            where: {
              id: environmentalId,
              inspectionId: id,
              // RA-8388: a row treated as unsigned is written only while it
              // still is. A signed capture can link it between the check
              // above and this write; the update then matches nothing and
              // the save is refused below, not written over signed values.
              ...(!signedEnvironmental && { evidenceItemId: null }),
            },
            // RA-8388: on a signed row the signed columns are left exactly
            // as stored. They were already proved unchanged above.
            data: signedEnvironmental
              ? withoutSignedFields("environmentalData", environmentalValues)
              : environmentalValues,
          });
          if (updated.count !== 1) throw new ReadingChangedError();
        } else {
          await createOrCollide(() =>
            tx.environmentalData.create({
              data: {
                ...(environmentalId && { id: environmentalId }),
                inspectionId: id,
                ...environmentalValues,
              },
            }),
          );
        }
      }

      // A kept reading is updated in place: only the fields this save sends
      // change, so its pin, room, flags, device, notes and recorded time stay.
      for (const reading of data.moistureReadings) {
        if (!reading.id || !retainedReadingIds.has(reading.id)) continue;
        const placement = {
          ...(reading.mapX !== undefined && { mapX: reading.mapX }),
          ...(reading.mapY !== undefined && { mapY: reading.mapY }),
          ...(reading.sketchRoomId !== undefined && { sketchRoomId: reading.sketchRoomId }),
        };
        if (pointReadingIds.has(reading.id)) {
          // The measurement was proved unchanged above; the round owns it.
          if (Object.keys(placement).length === 0) continue;
          const placed = await tx.moistureReading.updateMany({
            where: { id: reading.id, inspectionId: id, pointId: { not: null } },
            data: placement,
          });
          if (placed.count !== 1) throw new ReadingChangedError();
          continue;
        }
        const updated = await tx.moistureReading.updateMany({
          where: {
            id: reading.id,
            inspectionId: id,
            pointId: null,
            // RA-8388: as for the ambient row above. Unsigned at the check
            // must still be unsigned at the write.
            ...(!signedReadingIds.has(reading.id) && { evidenceItemId: null }),
          },
          data: {
            // RA-8388: on a signed reading the signed columns are left
            // exactly as stored. They were already proved unchanged above,
            // and writing the sanitised spelling back would itself be an
            // edit to a value a signature covers.
            ...(!signedReadingIds.has(reading.id) && {
              location: sanitizeString(reading.location, 200),
              surfaceType: sanitizeString(reading.surfaceType, 100),
              moistureLevel: reading.moistureLevel,
              depth: sanitizeString(reading.depth, 50),
            }),
            ...placement,
            ...(reading.isBaseline !== undefined && {
              isBaseline: reading.isBaseline,
            }),
            ...(reading.isMonitoringPoint !== undefined && {
              isMonitoringPoint: reading.isMonitoringPoint,
            }),
          },
        });
        if (updated.count !== 1) throw new ReadingChangedError();
      }

      const newReadings = data.moistureReadings.filter(
        (reading) => !reading.id || !retainedReadingIds.has(reading.id),
      );
      if (newReadings.length > 0) {
        await createOrCollide(() =>
          tx.moistureReading.createMany({
            data: newReadings.map((reading) => ({
              ...(reading.id && { id: reading.id }),
              inspectionId: id,
              location: sanitizeString(reading.location, 200),
              surfaceType: sanitizeString(reading.surfaceType, 100),
              moistureLevel: reading.moistureLevel,
              depth: sanitizeString(reading.depth, 50),
              mapX: reading.mapX ?? null,
              mapY: reading.mapY ?? null,
              sketchRoomId: reading.sketchRoomId ?? null,
              isBaseline: reading.isBaseline ?? false,
              isMonitoringPoint: reading.isMonitoringPoint ?? false,
              source: "manual",
            })),
          }),
        );
      }

      if (affectedAreas.length > 0) {
        for (const area of affectedAreas) {
          if (!area.id || !retainedAreaIds.has(area.id)) continue;
          const { id: areaId, inspectionId: _inspectionId, ...changes } = area;
          const updated = await tx.affectedArea.updateMany({
            where: { id: areaId, inspectionId: id },
            data: changes,
          });
          // Deleted elsewhere since the check: refuse, never re-create it.
          if (updated.count !== 1) throw new RowChangedError();
        }
        const newAreas = affectedAreas.filter(
          (area) => !area.id || !retainedAreaIds.has(area.id),
        );
        if (newAreas.length > 0) {
          try {
            await tx.affectedArea.createMany({ data: newAreas });
          } catch (error) {
            if (error && typeof error === "object" && "code" in error && error.code === "P2002") {
              throw new AreaIdCollisionError();
            }
            throw error;
          }
        }
      }

      // RA-8756: a kept line changes only the specification the form edits,
      // and only when the form sends one. Every kept line is still confirmed
      // here, as kept readings and areas are by their updates: one deleted
      // elsewhere since the check is refused, never reported as saved.
      const unchangedKeptScopeIds = data.scopeItems.flatMap((item) =>
        item.id && retainedScopeIds.has(item.id) && item.specification === undefined
          ? [item.id]
          : [],
      );
      if (unchangedKeptScopeIds.length > 0) {
        const stillStored = await tx.scopeItem.count({
          where: { inspectionId: id, id: { in: unchangedKeptScopeIds } },
        });
        if (stillStored !== unchangedKeptScopeIds.length) throw new RowChangedError();
      }
      for (const item of data.scopeItems) {
        if (!item.id || !retainedScopeIds.has(item.id)) continue;
        if (item.specification === undefined) continue;
        const updated = await tx.scopeItem.updateMany({
          where: { id: item.id, inspectionId: id },
          data: {
            specification: item.specification
              ? sanitizeString(item.specification, 2000)
              : null,
          },
        });
        // Deleted elsewhere since the check: refuse, never re-create it.
        if (updated.count !== 1) throw new RowChangedError();
      }
      const newScopeItems = data.scopeItems.filter(
        (item) => !item.id || !retainedScopeIds.has(item.id),
      );
      if (newScopeItems.length > 0) {
        try {
          await tx.scopeItem.createMany({
            data: newScopeItems.map((item) => ({
              ...(item.id && { id: item.id }),
              inspectionId: id,
              itemType: sanitizeString(item.itemType, 100),
              description: sanitizeString(item.description, 2000),
              specification: item.specification
                ? sanitizeString(item.specification, 2000)
                : null,
              autoDetermined: false,
              isRequired: true,
              isSelected: true,
            })),
          });
        } catch (error) {
          if (error && typeof error === "object" && "code" in error && error.code === "P2002") {
            throw new ScopeIdCollisionError();
          }
          throw error;
        }
      }

      if (data.manualClassification) {
        const waterCategory = categoryMap[data.manualClassification.category];
        const damageClass = classMap[data.manualClassification.class];
        await tx.waterDamageClassification.upsert({
          where: { inspectionId: id },
          create: {
            inspectionId: id,
            waterCategory,
            damageClass,
            gateClassificationComplete: true,
          },
          update: {
            waterCategory,
            damageClass,
            gateClassificationComplete: true,
          },
        });
        // RA-7709: the technician's own choice, recorded as theirs so submit
        // honours it. One row per inspection, however often the draft saves.
        await persistInspectionClassification(tx, id, {
          category: data.manualClassification.category,
          class: data.manualClassification.class,
          justification: MANUAL_OVERRIDE_JUSTIFICATION,
          standardReference: MANUAL_OVERRIDE_REFERENCE,
          confidence: 100,
          inputData: JSON.stringify({ source: "draft_snapshot" }),
          isFinal: false,
          reviewedBy: session.user.id,
        });
      } else if (data.manualClassification === null) {
        // An explicit clear from the form: drop the technician choice so
        // submit classifies automatically. A body without the field leaves
        // it alone. Draft only — this route refuses non-DRAFT inspections.
        await tx.classification.deleteMany({
          where: { inspectionId: id, reviewedBy: { not: null } },
        });
      }

      await tx.auditLog.create({
        data: {
          inspectionId: id,
          action: "Draft inspection snapshot synchronised",
          entityType: "Inspection",
          entityId: id,
          userId: session.user.id,
          changes: JSON.stringify({
            moistureReadings: data.moistureReadings.length,
            affectedAreas: data.affectedAreas.length,
            scopeItems: data.scopeItems.length,
            manualClassification: data.manualClassification ?? null,
          }),
        },
      });
    });

    // The save can delete readings as well as add them.
    if (data.moistureReadings.length > 0 || data.baseIds.moistureReadings.length > 0) {
      void notifyClientDryingChange(id);
    }

    return NextResponse.json({
      saved: true,
      counts: {
        environmentalData: data.environmentalData ? 1 : 0,
        moistureReadings: data.moistureReadings.length,
        affectedAreas: data.affectedAreas.length,
        scopeItems: data.scopeItems.length,
      },
    });
  } catch (error) {
    if (error instanceof ReadingIdCollisionError) {
      return apiError(request, {
        code: "VALIDATION",
        message: "Invalid reading ID",
        status: 422,
      });
    }
    if (error instanceof ReadingChangedError) {
      return apiError(request, {
        code: "CONFLICT",
        message: "A reading changed while saving. Reload the job, then save again.",
        status: 409,
      });
    }
    if (error instanceof RowChangedError) {
      return apiError(request, {
        code: "CONFLICT",
        message: "This job changed while saving. Reload the job, then save again.",
        status: 409,
      });
    }
    if (error instanceof ScopeIdCollisionError) {
      return apiError(request, {
        code: "VALIDATION",
        message: "Invalid scope item ID",
        status: 422,
      });
    }
    if (error instanceof InspectionNotDraftError) {
      return apiError(request, {
        code: "CONFLICT",
        message: "Only draft inspections can be synchronised",
        status: 409,
      });
    }
    if (error instanceof AreaIdCollisionError) {
      return apiError(request, {
        code: "VALIDATION",
        message: "Invalid affected area ID",
        status: 422,
      });
    }
    return fromException(request, error, {
      stage: "inspection-draft-snapshot",
    });
  }
}
