import { NextRequest, NextResponse } from "next/server";
import { getServerSession } from "next-auth";
import { authOptions } from "@/lib/auth";
import { prisma } from "@/lib/prisma";
import { ownRecords } from "@/lib/auth/own-records";
import { fromException } from "@/lib/api-errors";
import { toCsv } from "@/lib/csv/csv-cell";
import { INACTIVE_INSPECTION_STATUSES } from "@/lib/inspections/active-status";

export async function GET(request: NextRequest) {
  try {
    const session = await getServerSession(authOptions);
    if (!session?.user?.id)
      return NextResponse.json({ error: "Unauthorised" }, { status: 401 });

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
