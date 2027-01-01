import { capturedAt, TAKEN_AT_REFUSED } from "@/lib/offline/captured-at";
import { NextRequest, NextResponse } from "next/server";
import { notifyClientDryingChange } from "@/lib/pulse/notify-client-change";
import type { Prisma } from "@prisma/client";
import { getServerSession } from "next-auth";
import { authOptions } from "@/lib/auth";
import { prisma } from "@/lib/prisma";
import { sanitizeString } from "@/lib/sanitize";
import { applyRateLimit } from "@/lib/rate-limiter";
import { getIdempotencyKey, withIdempotency } from "@/lib/idempotency";
import {
  createMoistureReadingInTransaction,
  IdempotencyReservationLostError,
} from "@/lib/capture/moisture-reading-writer";
import { apiError, fromException } from "@/lib/api-errors";
import { getWorkspaceForUser } from "@/lib/workspace/provider-connections";
import { assertInspectionCapturable } from "@/lib/auth/assert-tenancy";

function parseMoistureFlag(value: unknown): boolean {
  if (value === true || value === "true" || value === 1 || value === "1") {
    return true;
  }
  return false;
}

// POST - Add moisture reading
export async function POST(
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
  const userId = session.user.id;

  const rateLimited = await applyRateLimit(request, {
    windowMs: 60 * 1000,
    maxRequests: 60,
    prefix: "moisture",
    key: userId,
  });
  if (rateLimited) return rateLimited;

  const { id } = await params;

  let inspection;
  let scope: Prisma.InspectionWhereInput = { id };
  let workspace;
  try {
    // RA-7755: any member of the job's business may add a reading, not only
    // the creator. Create-only handler, so the capture reach applies.
    const access = await assertInspectionCapturable(session, id);
    inspection = access.ok ? { id: access.data.id } : null;
    if (access.ok) scope = { ...access.data.inspectionManyWhere, id };
    // RA-7586: the sync ledger is keyed to the caller's workspace, not
    // Inspection.workspaceId, which no create path writes.
    workspace = inspection ? await getWorkspaceForUser(userId) : null;
  } catch (error) {
    return fromException(request, error, { stage: "moisture-lookup" });
  }

  if (!inspection) {
    return apiError(request, {
      code: "NOT_FOUND",
      message: "Inspection not found",
      status: 404,
    });
  }

  // RA-1266: moisture readings are time-series — retry creates
  // duplicate readings, polluting the drying trend.
  return withIdempotency(
    request,
    userId,
    async (rawBody) => {
      try {
        let body: any;
        try {
          body = rawBody ? JSON.parse(rawBody) : {};
        } catch {
          return apiError(request, {
            code: "VALIDATION",
            message: "Invalid JSON body",
            status: 400,
          });
        }

        // Validate required fields
        if (!body.location || !body.location.trim()) {
          return apiError(request, {
            code: "VALIDATION",
            message: "Location is required",
            status: 400,
          });
        }

        if (!body.surfaceType) {
          return apiError(request, {
            code: "VALIDATION",
            message: "Surface type is required",
            status: 400,
          });
        }

        // Explicit typeof + isNaN guards: JS comparisons on null/NaN both return false,
        // allowing null/NaN to silently pass a < 0 || > 100 check and corrupt the DB.
        const rawLevel = body.moistureLevel;
        if (
          typeof rawLevel !== "number" ||
          isNaN(rawLevel) ||
          rawLevel < 0 ||
          rawLevel > 100
        ) {
          return apiError(request, {
            code: "VALIDATION",
            message: "Moisture level must be a number between 0 and 100",
            status: 400,
          });
        }

        // Create moisture reading
        // Note: mapX/mapY are set separately when user places reading on the floor plan map
        //
        // RA-1312: the server accepts `photoUrl: null` unconditionally. If the
        // client intended to attach a photo but the Cloudinary upload failed
        // (offline, 5xx, rate-limited), the client MAY still submit this create
        // — the reading persists without the photo, and no one knows. Emit a
        // structured counter when photoUrl is null so ops can detect the
        // pattern. A follow-up ticket covers the client-side change: require
        // `photoIntended: true/false` explicitly, reject when photoIntended=true
        // but photoUrl=null.
        const photoUrl = body.photoUrl || null;
        if (photoUrl === null) {
          console.info(
            `[moisture.create] photo-less save for inspection ${id} (RA-1312 tracking)`,
          );
        }
        const createData: Record<string, unknown> = {
          inspectionId: id,
          location: sanitizeString(body.location.trim(), 200),
          surfaceType: sanitizeString(body.surfaceType, 100),
          moistureLevel: rawLevel,
          depth: sanitizeString(body.depth || "Surface", 50),
          notes: body.notes ? sanitizeString(body.notes, 2000) : null,
          photoUrl,
          // RA-1611: BLE source tag ("ble" | "cloud" | "ocr" | "manual")
          source: ["ble", "cloud", "ocr", "manual"].includes(body.source)
            ? body.source
            : "manual",
          isBaseline: parseMoistureFlag(body.isBaseline),
          isMonitoringPoint: parseMoistureFlag(body.isMonitoringPoint),
        };
        // A reading that waited for signal keeps the time it was taken; createdAt
        // is still when it arrived.
        const taken = capturedAt(request.headers);
        if (!taken.ok) {
          return apiError(request, {
            code: "VALIDATION",
            message: TAKEN_AT_REFUSED,
            status: 400,
          });
        }
        if (taken.at) createData.recordedAt = taken.at;
        // Meter identity and unit (RA-1141 columns). A meter-photo reading now
        // keeps what the photo showed instead of dropping it. Unit is an
        // allow-list; vendor and model are sanitised free text.
        if (
          typeof body.unit === "string" &&
          ["PERCENT_MC", "WME", "RH", "CELSIUS"].includes(body.unit)
        ) {
          createData.unit = body.unit;
        }
        if (typeof body.deviceVendor === "string" && body.deviceVendor.trim()) {
          createData.deviceVendor = sanitizeString(body.deviceVendor.trim(), 100);
        }
        if (typeof body.deviceModel === "string" && body.deviceModel.trim()) {
          createData.deviceModel = sanitizeString(body.deviceModel.trim(), 100);
        }

        const rawSketchRoomId =
          typeof body.sketchRoomId === "string" ? body.sketchRoomId.trim() : "";
        if (rawSketchRoomId) {
          const room = await prisma.sketchRoom.findFirst({
            where: {
              id: rawSketchRoomId,
              detachedAt: null,
              sketch: { inspectionId: id },
            },
            select: { id: true },
          });
          if (!room) {
            return apiError(request, {
              code: "VALIDATION",
              message: "The selected room does not belong to this job.",
              status: 422,
            });
          }
          createData.sketchRoomId = room.id;
        }
        // Include mapX/mapY only if provided — clamp to [0, 1] normalised range; reject non-finite
        if (body.mapX !== undefined && body.mapX !== null) {
          const mx = parseFloat(body.mapX);
          if (!isFinite(mx))
            return apiError(request, {
              code: "VALIDATION",
              message: "mapX must be a finite number",
              status: 400,
            });
          createData.mapX = Math.min(1, Math.max(0, mx));
        }
        if (body.mapY !== undefined && body.mapY !== null) {
          const my = parseFloat(body.mapY);
          if (!isFinite(my))
            return apiError(request, {
              code: "VALIDATION",
              message: "mapY must be a finite number",
              status: 400,
            });
          createData.mapY = Math.min(1, Math.max(0, my));
        }

        // RA-8940: the reading, its audit row and the cached reply commit
        // together. A failed audit write used to leave the reading saved
        // behind a 5xx; the retry with the same key then saved a second one.
        const keyResult = getIdempotencyKey(request);
        const key = keyResult.ok ? keyResult.key : null;
        const moistureReading = await prisma.$transaction(async (tx) => {
          // The job lock (the job row, as visit writes and drying-goal
          // certification claim it): a reading and a certificate never cross.
          // Claimed with the caller's scope, so reach lost since the check
          // above writes nothing.
          const claimed = await tx.inspection.updateMany({ where: scope, data: { updatedAt: new Date() } });
          if (claimed.count === 0) return null;
          return createMoistureReadingInTransaction(tx, {
            inspectionId: id,
            userId,
            data: createData,
            idempotency: key
              ? {
                  scope: userId,
                  key,
                  method: "POST",
                  path: request.nextUrl.pathname,
                  rawBody,
                }
              : null,
          });
        });

        if (!moistureReading) {
          return apiError(request, {
            code: "NOT_FOUND",
            message: "Inspection not found",
            status: 404,
          });
        }

        void notifyClientDryingChange(id);

        return NextResponse.json(
          { moistureReading },
          {
            status: 201,
            ...(key
              ? {
                  headers: {
                    "X-RestoreAssist-Idempotency-Completed-In-Transaction":
                      "true",
                  },
                }
              : {}),
          },
        );
      } catch (error) {
        if (error instanceof IdempotencyReservationLostError) {
          // Nothing was written. Keep the reservation so a retry waits for
          // it to lapse, then runs once.
          const response = apiError(request, {
            code: "CONFLICT",
            message: "The reading could not be confirmed. Try again.",
            status: 409,
          });
          response.headers.set("X-RestoreAssist-Idempotency-Uncertain", "true");
          return response;
        }
        return fromException(request, error, { stage: "moisture-create" });
      }
    },
    {
      successCompletedInHandler: "when-marked",
      ...(workspace
        ? {
            clientMutation: {
              workspaceId: workspace.id,
              userId,
              inspectionId: id,
              mutationType: "moisture-reading",
            },
          }
        : {}),
    },
  );
}
