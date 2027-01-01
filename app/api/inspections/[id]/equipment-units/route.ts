/**
 * Gap sweep 17/12/2026, item 1 — hire units on a job (no prices).
 *
 * GET /api/inspections/[id]/equipment-units
 * Organisation read reach, as the visit list. Prices are not here: they are
 * shown only in the invoice suggestions, to callers who may see money.
 */
import { NextRequest, NextResponse } from "next/server";
import { getServerSession } from "next-auth";
import { authOptions } from "@/lib/auth";
import { prisma } from "@/lib/prisma";
import { apiError, fromException } from "@/lib/api-errors";
import { assertInspectionReadable } from "@/lib/auth/assert-tenancy";

const UNIT_LIST_LIMIT = 200;

export async function GET(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> },
) {
  try {
    const session = await getServerSession(authOptions);
    const { id } = await params;
    const tenancy = await assertInspectionReadable(session, id);
    if (!tenancy.ok) {
      return apiError(request, {
        code: tenancy.status === 401 ? "UNAUTHORIZED" : "NOT_FOUND",
        message: tenancy.status === 401 ? "Unauthorized" : "Inspection not found",
        status: tenancy.status === 401 ? 401 : 404,
      });
    }
    const units = await prisma.siteEquipmentUnit.findMany({
      where: { inspectionId: id },
      orderBy: [{ placedAt: "asc" }, { id: "asc" }],
      take: UNIT_LIST_LIMIT,
      select: {
        id: true,
        unitLabel: true,
        equipmentType: true,
        placedAt: true,
        removedAt: true,
        placedVisit: { select: { visitNumber: true } },
        removedVisit: { select: { visitNumber: true } },
      },
    });
    return NextResponse.json({
      data: units.map((u) => ({
        id: u.id,
        unitLabel: u.unitLabel,
        equipmentType: u.equipmentType,
        placedAt: u.placedAt,
        removedAt: u.removedAt,
        placedVisitNumber: u.placedVisit.visitNumber,
        removedVisitNumber: u.removedVisit?.visitNumber ?? null,
      })),
    });
  } catch (error) {
    return fromException(request, error, { stage: "site-equipment-list" });
  }
}
