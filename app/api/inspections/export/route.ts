import { NextRequest, NextResponse } from "next/server";
import { getServerSession } from "next-auth";
import { authOptions } from "@/lib/auth";
import { prisma } from "@/lib/prisma";
import { ownRecords } from "@/lib/auth/own-records";
import { resolveExportScope } from "@/lib/account/export-scope";
import { apiError, fromException } from "@/lib/api-errors";
import { toCsv } from "@/lib/csv/csv-cell";
import { INACTIVE_INSPECTION_STATUSES } from "@/lib/inspections/active-status";

export async function GET(request: NextRequest) {
  try {
    const session = await getServerSession(authOptions);
    if (!session?.user?.id)
      return NextResponse.json({ error: "Unauthorised" }, { status: 401 });

    // RA-9294: `ownRecords` below needs a full leave record, which people
    // removed before 04/10/2026 do not have. Any trace of another business, or
    // membership that cannot be read, and no jobs come out.
    const scope = await resolveExportScope(session.user.id);
    if (scope === "unconfirmed") {
      return apiError(request, {
        code: "UPSTREAM_FAILED",
        message:
          "We could not confirm which business your jobs belong to, so no jobs were exported. Try again later. If it keeps happening, sign in again.",
        status: 503,
      });
    }
    if (scope !== "full") {
      return apiError(request, {
        code: "FORBIDDEN",
        message:
          "You cannot export jobs, because you have belonged to another business. Ask the owner of that business for job records.",
        status: 403,
      });
    }

    const { searchParams } = new URL(request.url);
    const from = searchParams.get("from");
    const to = searchParams.get("to");
    const status = searchParams.get("status");

    const where: Record<string, unknown> = {
      ...(await ownRecords(session.user.id)),
    };
    if (from || to) {
      const createdAt: Record<string, Date> = {};
      if (from) createdAt.gte = new Date(from);
      if (to) {
        // Include the full end date by setting to end-of-day
        const toDate = new Date(to);
        toDate.setHours(23, 59, 59, 999);
        createdAt.lte = toDate;
      }
      where.createdAt = createdAt;
    }
    if (status === "active") {
      where.status = { notIn: [...INACTIVE_INSPECTION_STATUSES] };
    } else if (status && status !== "ALL") {
      where.status = status;
    }

    const EXPORT_LIMIT = 5000;
    const inspections = await prisma.inspection.findMany({
      where,
      orderBy: { createdAt: "desc" },
      take: EXPORT_LIMIT,
      select: {
        id: true,
        inspectionNumber: true,
        propertyAddress: true,
        propertyPostcode: true,
        status: true,
        createdAt: true,
        technicianName: true,
        _count: { select: { moistureReadings: true, photos: true } },
      },
    });

    // Build CSV
    const headers = [
      "ID",
      "Inspection Number",
      "Address",
      "Postcode",
      "Status",
      "Technician",
      "Moisture Readings",
      "Photos",
      "Created At",
    ];

    const rows = inspections.map((i) => [
      i.id,
      i.inspectionNumber ?? "",
      i.propertyAddress ?? "",
      i.propertyPostcode ?? "",
      i.status,
      i.technicianName ?? "",
      i._count?.moistureReadings ?? 0,
      i._count?.photos ?? 0,
      new Date(i.createdAt).toISOString(),
    ]);

    const csv = toCsv([headers, ...rows]);
    const truncated = inspections.length === EXPORT_LIMIT;

    return new NextResponse(csv, {
      headers: {
        "Content-Type": "text/csv",
        "Content-Disposition": `attachment; filename="inspections-export-${new Date().toISOString().slice(0, 10)}.csv"`,
        ...(truncated
          ? {
              "X-Export-Truncated": "true",
              "X-Export-Limit": String(EXPORT_LIMIT),
            }
          : {}),
      },
    });
  } catch (err) {
    return fromException(request, err, { stage: "inspections/export:get" });
  }
}
