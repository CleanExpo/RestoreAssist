import { NextRequest, NextResponse } from "next/server";
import { getServerSession } from "next-auth";
import { authOptions } from "@/lib/auth";
import { prisma } from "@/lib/prisma";
import { assertInspectionReadable } from "@/lib/auth/assert-tenancy";
import { assessDryingReadiness } from "@/lib/inspections/drying-readiness";
import { dryingLocationForReading } from "@/lib/moisture/reading-room-join";
import { apiError, fromException } from "@/lib/api-errors";

// GET /api/inspections/[id]/drying-status — read-only S500 drying readiness:
// is the job dry enough to sign off? Advisory for the close-confirm UI; it does
// NOT touch the close transaction. Rule 1: auth. Rule 4: explicit select.
export async function GET(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> },
) {
  try {
    const session = await getServerSession(authOptions);
    if (!session?.user?.id) {
      return apiError(request, { code: "UNAUTHORIZED", message: "Unauthorized", status: 401 });
    }

    const { id } = await params;

    const tenancy = await assertInspectionReadable(session, id);
    if (!tenancy.ok) {
      return NextResponse.json(
        { error: tenancy.reason },
        { status: tenancy.status },
      );
    }

    const select = {
      location: true,
      sketchRoomId: true,
      sketchRoom: { select: { name: true } },
      surfaceType: true,
      moistureLevel: true,
      unit: true,
      isBaseline: true,
    } as const;
    const [unpointed, points, openVisit] = await Promise.all([
      prisma.moistureReading.findMany({
        where: { inspectionId: id, invalidatedAt: null, pointId: null },
        select,
        orderBy: { recordedAt: "desc" },
        // RA-9362: a late reading is filed under the time it was taken, so a wet
        // spot can sit behind many newer rows. Far above any real job.
        take: 5000,
      }),
      // As certification judges a point: by its newest valid reading, and one
      // without a reading is not dry. Removed material has nothing to dry.
      prisma.moisturePoint.findMany({
        where: { inspectionId: id, status: { in: ["ACTIVE", "STOPPED"] } },
        select: {
          readings: {
            where: { invalidatedAt: null },
            select,
            orderBy: [{ recordedAt: "desc" }, { id: "desc" }],
            take: 1,
          },
        },
      }),
      prisma.siteVisit.findFirst({
        where: { inspectionId: id, submittedAt: null },
        select: { visitNumber: true },
      }),
    ]);

    const readiness = assessDryingReadiness(
      [...unpointed, ...points.flatMap((p) => p.readings)].map((r) => ({
        location: dryingLocationForReading(r),
        surfaceType: r.surfaceType ?? null,
        moistureLevel: r.moistureLevel,
        unit: r.unit ?? null,
        isBaseline: r.isBaseline,
      })),
      {
        unreadPoints: points.filter((p) => p.readings.length === 0).length,
        openVisitNumber: openVisit?.visitNumber ?? null,
      },
    );

    return NextResponse.json({ data: readiness });
  } catch (error) {
    return fromException(request, error, { stage: "inspections/drying-status GET" });
  }
}
