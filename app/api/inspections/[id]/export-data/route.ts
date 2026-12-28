import { NextRequest, NextResponse } from "next/server";
import { getServerSession } from "next-auth";
import { authOptions } from "@/lib/auth";
import { prisma } from "@/lib/prisma";
import { resolveInspectionReach } from "@/lib/auth/assert-tenancy";
import { apiError, fromException } from "@/lib/api-errors";
import { resolveAreaSqm } from "@/lib/units";
import type { InspectionReportData } from "@/lib/pdf-export";

type RouteContext = {
  params: Promise<{ id: string }>;
};

// GET /api/inspections/[id]/export-data
// Assembles all inspection data required for client-side PDF export.
export async function GET(request: NextRequest, context: RouteContext) {
  try {
    const session = await getServerSession(authOptions);
    if (!session?.user?.id) {
      return apiError(request, {
        code: "UNAUTHORIZED",
        message: "Unauthorized",
        status: 401,
      });
    }

    const { id } = await context.params;

    // D-023: everyone in the business reads the business's jobs. The reach is
    // the caller's organisation, not the caller (RA-8734).
    const reach = await resolveInspectionReach(session);
    if (!reach.ok) {
      return apiError(request, {
        code: reach.status === 401 ? "UNAUTHORIZED" : "NOT_FOUND",
        message: reach.reason,
        status: reach.status,
      });
    }

    const inspection = await prisma.inspection.findFirst({
      where: { AND: [{ id }, reach.data] },
      include: {
        affectedAreas: {
          orderBy: { createdAt: "asc" },
          select: {
            roomZoneId: true,
            waterSource: true,
            category: true,
            affectedAreaSqm: true,
            affectedSquareFootage: true,
          },
        },
        moistureReadings: {
          orderBy: { createdAt: "desc" },
          take: 30,
          select: {
            recordedAt: true,
            createdAt: true,
            location: true,
            surfaceType: true,
            moistureLevel: true,
          },
        },
        scopeItems: {
          where: { isSelected: true },
          orderBy: { createdAt: "asc" },
          select: {
            description: true,
            quantity: true,
            unit: true,
            justification: true,
            itemType: true,
          },
        },
        classifications: {
          orderBy: { createdAt: "desc" },
          take: 1,
          select: {
            category: true,
            class: true,
          },
        },
        user: {
          select: {
            name: true,
          },
        },
      },
    });

    if (!inspection) {
      return apiError(request, {
        code: "NOT_FOUND",
        message: "Inspection not found",
        status: 404,
      });
    }

    const primaryClassification = inspection.classifications[0] ?? null;

    const payload: InspectionReportData = {
      inspection: {
        inspectionNumber: inspection.inspectionNumber,
        status: inspection.status,
        propertyAddress:
          `${inspection.propertyAddress} ${inspection.propertyPostcode}`.trim(),
        inspectionDate: inspection.inspectionDate?.toISOString() ?? null,
        createdAt: inspection.createdAt.toISOString(),
        completedAt: null,
        technician: inspection.user?.name
          ? { name: inspection.user.name, licenceNumber: null }
          : inspection.technicianName
            ? { name: inspection.technicianName, licenceNumber: null }
            : null,
        damageCategory: primaryClassification?.category ?? null,
        damageClass: primaryClassification?.class ?? null,
        affectedAreaM2:
          inspection.affectedAreas.length > 0
            ? inspection.affectedAreas.reduce(
                (sum, a) => sum + resolveAreaSqm(a),
                0,
              )
            : null,
        notes: null,
      },
      areas: inspection.affectedAreas.map((a) => ({
        roomName: a.roomZoneId,
        material: a.waterSource,
        damageCategory: a.category ?? primaryClassification?.category ?? "—",
        areaM2: resolveAreaSqm(a),
      })),
      moistureReadings: inspection.moistureReadings.map((r) => ({
        // When it reached the server. The offline queue, also in a tab opened
        // before a release, looks for its own sends by this (RA-9362).
        readingDate: r.createdAt.toISOString(),
        takenAt: r.recordedAt.toISOString(),
        location: r.location,
        material: r.surfaceType,
        moistureContent: r.moistureLevel,
        status:
          r.moistureLevel < 15
            ? "Normal"
            : r.moistureLevel < 25
              ? "Elevated"
              : "High",
      })),
      scopeItems: inspection.scopeItems.map((s) => ({
        description: s.description,
        quantity: s.quantity,
        unit: s.unit,
        iicrcReference: s.justification,
        itemType: s.itemType,
      })),
    };

    return NextResponse.json(payload);
  } catch (error) {
    return fromException(request, error, { stage: "inspection-export-data" });
  }
}
