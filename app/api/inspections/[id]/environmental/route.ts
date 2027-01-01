import { capturedAt, TAKEN_AT_REFUSED } from "@/lib/offline/captured-at";
import { NextRequest, NextResponse } from "next/server";
import { getServerSession } from "next-auth";
import { authOptions } from "@/lib/auth";
import type { Prisma } from "@prisma/client";
import { prisma } from "@/lib/prisma";
import { sanitizeString } from "@/lib/sanitize";
import { withIdempotency } from "@/lib/idempotency";
import { apiError, fromException } from "@/lib/api-errors";
import { getWorkspaceForUser } from "@/lib/workspace/provider-connections";
import {
  assertInspectionAssignedWrite,
  writeWithinInspectionScope,
} from "@/lib/auth/assert-tenancy";

// POST - Add or update environmental data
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
  const { id } = await params;

  let inspection;
  let workspace;
  let writeScope: Prisma.InspectionWhereInput | undefined;
  try {
    // D-028: the owner's reach, plus the technician assigned to the job.
    const tenancy = await assertInspectionAssignedWrite(session, id);
    writeScope = tenancy.ok ? tenancy.data.inspectionManyWhere : undefined;
    inspection = writeScope
      ? await prisma.inspection.findFirst({
          where: writeScope,
          select: { id: true },
        })
      : null;
    // RA-7586: the sync ledger is keyed to the caller's workspace, not
    // Inspection.workspaceId, which no create path writes.
    workspace = inspection ? await getWorkspaceForUser(userId) : null;
  } catch (error) {
    return fromException(request, error, { stage: "environmental-lookup" });
  }

  if (!inspection || !writeScope) {
    return apiError(request, {
      code: "NOT_FOUND",
      message: "Inspection not found",
      status: 404,
    });
  }
  const scope = writeScope;

  // RA-1266: EnvironmentalData is a time-series (M-7) — each POST creates
  // a new reading row. Retry would create duplicate readings for the same
  // timestamp, which pollutes the drying-trend chart.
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

        if (body.ambientTemperature !== undefined) {
          if (body.ambientTemperature < -20 || body.ambientTemperature > 55) {
            return apiError(request, {
              code: "VALIDATION",
              message: "Temperature must be between -20°C and 55°C",
              status: 400,
            });
          }
        }

        if (body.humidityLevel !== undefined) {
          if (body.humidityLevel < 0 || body.humidityLevel > 100) {
            return apiError(request, {
              code: "VALIDATION",
              message: "Humidity must be between 0% and 100%",
              status: 400,
            });
          }
        }

        const taken = capturedAt(request.headers);
        if (!taken.ok) {
          return apiError(request, {
            code: "VALIDATION",
            message: TAKEN_AT_REFUSED,
            status: 400,
          });
        }

        const sanitizedNotes = body.notes
          ? sanitizeString(body.notes, 2000)
          : null;
        const sanitizedWeather = body.weatherConditions
          ? sanitizeString(body.weatherConditions, 200)
          : null;

        // D-028: re-check the caller's reach inside the write, so a
        // reassignment between the check and the write changes 0 rows.
        const environmentalData = await writeWithinInspectionScope(
          scope,
          { updatedAt: new Date() },
          (tx) =>
            tx.environmentalData.create({
              data: {
                inspectionId: id,
                ambientTemperature: body.ambientTemperature,
                humidityLevel: body.humidityLevel,
                dewPoint: body.dewPoint,
                airCirculation: body.airCirculation ?? false,
                weatherConditions: sanitizedWeather,
                notes: sanitizedNotes,
                // Undefined leaves the time it arrived.
                recordedAt: taken.at,
              },
            }),
        );
        if (!environmentalData) {
          return apiError(request, {
            code: "NOT_FOUND",
            message: "Inspection not found",
            status: 404,
          });
        }

        await prisma.auditLog.create({
          data: {
            inspectionId: id,
            action: "Environmental data added/updated",
            entityType: "EnvironmentalData",
            entityId: environmentalData.id,
            userId,
            changes: JSON.stringify({
              ambientTemperature: environmentalData.ambientTemperature,
              humidityLevel: environmentalData.humidityLevel,
              dewPoint: environmentalData.dewPoint,
              airCirculation: environmentalData.airCirculation,
              weatherConditions: environmentalData.weatherConditions,
              notes: environmentalData.notes,
            }),
          },
        });

        return NextResponse.json({ environmentalData });
      } catch (error) {
        return fromException(request, error, { stage: "save" });
      }
    },
    workspace
      ? {
          clientMutation: {
            workspaceId: workspace.id,
            userId,
            inspectionId: id,
            mutationType: "environmental-data",
          },
        }
      : undefined,
  );
}
