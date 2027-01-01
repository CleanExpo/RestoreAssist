import { NextRequest, NextResponse } from "next/server";
import { verifyPortalToken } from "@/lib/portal-token";
import { prisma } from "@/lib/prisma";
import { applyRateLimit } from "@/lib/rate-limiter";
import { apiError, fromException } from "@/lib/api-errors";
import {
  MAX_PORTAL_AFFECTED_AREAS,
  PORTAL_AFFECTED_AREAS_INCLUDE,
} from "@/lib/portal/portal-affected-areas";
import { portalReportRelease } from "@/lib/portal/report-release";

const MAX_PORTAL_SCOPE_ITEMS = 200;

export async function GET(
  request: NextRequest,
  { params }: { params: Promise<{ token: string }> },
) {
  try {
    const rateLimited = await applyRateLimit(request, {
      maxRequests: 60,
      windowMs: 15 * 60 * 1000,
      prefix: "portal-token",
    });
    if (rateLimited) return rateLimited;

    const { token } = await params;
    const verified = verifyPortalToken(token);

    if (!verified) {
      return apiError(request, {
        code: "UNAUTHORIZED",
        message: "expired",
        status: 401,
      });
    }

    const { inspectionId } = verified;

    const [
      inspection,
      moistureCount,
      latestMoisture,
      affectedAreaCount,
      scopeItemCount,
    ] = await Promise.all([
      prisma.inspection.findUnique({
        where: { id: inspectionId },
        include: {
          affectedAreas: PORTAL_AFFECTED_AREAS_INCLUDE,
          scopeItems: {
            where: { isSelected: true },
            select: {
              id: true,
            },
            orderBy: { createdAt: "asc" },
            take: MAX_PORTAL_SCOPE_ITEMS,
          },
          report: {
            select: { status: true, id: true, workspaceId: true },
          },
        },
      }),
      // RA-8476: voided readings are kept for audit but never shown to the client.
      prisma.moistureReading.count({
        where: { inspectionId, invalidatedAt: null },
      }),
      prisma.moistureReading.findFirst({
        where: { inspectionId, invalidatedAt: null },
        orderBy: { recordedAt: "desc" },
        select: { recordedAt: true },
      }),
      prisma.affectedArea.count({ where: { inspectionId } }),
      prisma.scopeItem.count({
        where: { inspectionId, isSelected: true },
      }),
    ]);

    if (!inspection) {
      return apiError(request, {
        code: "UNAUTHORIZED",
        message: "expired",
        status: 401,
      });
    }

    const latestDate = latestMoisture?.recordedAt ?? null;

    const completed = inspection.report?.status === "COMPLETED";
    const release =
      completed && inspection.report
        ? await portalReportRelease(inspection.report)
        : ({ held: false } as const);

    // Public-safe payload — strip pricing, internal fields, notes
    const publicData = {
      inspectionNumber: inspection.inspectionNumber,
      propertyAddress: inspection.propertyAddress,
      technicianName: inspection.technicianName,
      inspectionDate: inspection.inspectionDate,
      status: inspection.status,
      affectedAreas: inspection.affectedAreas.map((a) => ({
        id: a.id,
        roomZoneId: a.roomZoneId,
      })),
      scopeItems: inspection.scopeItems.map((s) => ({
        id: s.id,
        label: "Restoration work item included",
      })),
      limits: {
        affectedAreasReturned: inspection.affectedAreas.length,
        affectedAreasTotal: affectedAreaCount,
        affectedAreasTruncated:
          affectedAreaCount > MAX_PORTAL_AFFECTED_AREAS,
        scopeItemsReturned: inspection.scopeItems.length,
        scopeItemsTotal: scopeItemCount,
        scopeItemsTruncated: scopeItemCount > MAX_PORTAL_SCOPE_ITEMS,
      },
      progressChecks: {
        latestCheckDate: latestDate,
        completedCheckCount: moistureCount,
        summary:
          moistureCount > 0
            ? "Your technician is recording drying progress."
            : "No drying progress checks have been recorded yet.",
      },
      // UNI-4249: the latest reading may be from a different spot. Pause
      // this optional result; null means unavailable, not no readings.
      dryingProgress: null,
      dryingProgressAvailable: false,
      reportReady: completed && !release.held,
      reportHeld: release.held
        ? { message: release.message, payUrl: release.payUrl }
        : null,
    };

    return NextResponse.json(publicData);
  } catch (error) {
    console.error("Portal token fetch error:", error);
    return fromException(request, error, { stage: "portal/token:get" });
  }
}
