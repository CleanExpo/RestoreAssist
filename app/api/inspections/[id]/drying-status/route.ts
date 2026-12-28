import { NextRequest, NextResponse } from "next/server";
import { getServerSession } from "next-auth";
import { authOptions } from "@/lib/auth";
import { prisma } from "@/lib/prisma";
import { assertInspectionReadable } from "@/lib/auth/assert-tenancy";
import {
  DRYING_READING_ORDER,
  DRYING_READING_SELECT,
  judgeDrying,
} from "@/lib/drying-goal/evidence";
import { moistureText } from "@/lib/moisture/units";
import { dryingLocationForReading } from "@/lib/moisture/reading-room-join";
import { apiError, fromException } from "@/lib/api-errors";

// GET /api/inspections/[id]/drying-status — read-only drying readiness:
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

    const [rows, goal] = await Promise.all([
      prisma.moistureReading.findMany({
        where: { inspectionId: id, invalidatedAt: null },
        select: {
          ...DRYING_READING_SELECT,
          sketchRoom: { select: { name: true, floorNumber: true } },
        },
        orderBy: DRYING_READING_ORDER,
      }),
      prisma.dryingGoalRecord.findUnique({
        where: { inspectionId: id },
        select: { materialTargets: true },
      }),
    ]);

    const judged = judgeDrying(rows, goal?.materialTargets);
    const byId = new Map(rows.map((row) => [row.id, row]));
    const place = (id: string | undefined, location: string) => {
      const row = id === undefined ? undefined : byId.get(id);
      return row ? dryingLocationForReading(row) : location;
    };
    const readiness = {
      /** The same answer the sign-off gives. */
      ready: judged.met,
      /** Points whose latest reading could be compared with a goal. */
      totalAssessed: judged.readings.length - judged.notComparedCount,
      /** Points with nothing to hold them to yet: neither wet nor dry. */
      notComparedCount: judged.notComparedCount,
      wetCount: judged.failing.length,
      hasBaseline: judged.referenceCount > 0,
      wet: judged.failing.map((gap) => ({
        location: place(gap.id, gap.location),
        material: gap.surfaceType,
        summary: `${place(gap.id, gap.location)}: ${gap.surfaceType} at ${moistureText(gap.moistureLevel, gap.unit, gap.unitAssumed)}, goal ${moistureText(gap.target, gap.unit)}`,
      })),
      blockers: judged.outstanding,
    };

    return NextResponse.json({ data: readiness });
  } catch (error) {
    return fromException(request, error, { stage: "inspections/drying-status GET" });
  }
}
