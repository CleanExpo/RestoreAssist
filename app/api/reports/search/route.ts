import { ownRecordsSql } from "@/lib/auth/own-records";
import { NextRequest, NextResponse } from "next/server";
import { getServerSession } from "next-auth";
import { authOptions } from "@/lib/auth";
import { prisma } from "@/lib/prisma";
import { Prisma } from "@prisma/client";
import { toPostgresTsquery, validateSearchParams } from "@/lib/search-utils";
import { apiError, fromException } from "@/lib/api-errors";

export async function GET(request: NextRequest) {
  try {
    const session = await getServerSession(authOptions);

    if (!session?.user?.id) {
      return apiError(request, {
        code: "UNAUTHORIZED",
        message: "Unauthorized",
        status: 401,
      });
    }

    const { searchParams } = new URL(request.url);
    const q = searchParams.get("q");
    const status = searchParams.get("status");
    const hazardType = searchParams.get("hazardType");
    const dateFrom = searchParams.get("dateFrom");
    const dateTo = searchParams.get("dateTo");
    const limit = Math.min(Math.max(parseInt(searchParams.get("limit") ?? "") || 20, 1), 100);
    const offset = Math.max(parseInt(searchParams.get("offset") ?? "") || 0, 0);

    // Validate search parameters
    const validation = validateSearchParams({
      q: q || "",
      limit,
      offset,
      status: status || undefined,
      hazardType: hazardType || undefined,
      dateFrom: dateFrom || undefined,
      dateTo: dateTo || undefined,
    });

    if (!validation.valid) {
      return apiError(request, {
        code: "VALIDATION",
        message: validation.errors?.join(", ") ?? "Invalid search parameters",
        status: 400,
      });
    }

    const query = validation.query!;
    const tsquery = toPostgresTsquery(query);
    const userId = session.user.id;

    // RA-892 / RA-1167: Build WHERE via Prisma.sql fragments so all values are
    // parameterized. Previous string-interpolated whereClause was SQL-injectable
    // via ?status=' OR 1=1-- and similar payloads (CLAUDE.md rule 6).
    let whereFragment = Prisma.sql`${await ownRecordsSql(userId)}
      AND search_vector @@ to_tsquery('english', ${tsquery})`;

    if (status && status !== "all") {
      whereFragment = Prisma.sql`${whereFragment} AND "status" = ${status}`;
    }

    if (hazardType && hazardType !== "all") {
      whereFragment = Prisma.sql`${whereFragment} AND "hazardType" = ${hazardType}`;
    }

    if (dateFrom) {
      whereFragment = Prisma.sql`${whereFragment} AND "createdAt" >= ${dateFrom}::timestamp`;
    }

    if (dateTo) {
      whereFragment = Prisma.sql`${whereFragment} AND "createdAt" <= ${dateTo}::timestamp`;
    }

    // Execute search query — all values are parameterized by Prisma.sql
    const reports = await prisma.$queryRaw<any[]>(Prisma.sql`
      SELECT
        id,
        "reportNumber",
        title,
        "clientName",
        "propertyAddress",
        "hazardType",
        "waterCategory",
        description,
        status,
        "createdAt",
        "updatedAt",
        ts_rank(search_vector, to_tsquery('english', ${tsquery})) as rank
      FROM "Report"
      WHERE ${whereFragment}
      ORDER BY rank DESC, "updatedAt" DESC
      LIMIT ${limit}
      OFFSET ${offset}
    `);

    // Get total count
    const totalResult = await prisma.$queryRaw<[{ count: bigint }]>(Prisma.sql`
      SELECT COUNT(*) as count
      FROM "Report"
      WHERE ${whereFragment}
    `);

    const totalCount = Number(totalResult[0].count);

    return NextResponse.json({
      query,
      reports: reports.map((r) => ({
        id: r.id,
        reportNumber: r.reportNumber,
        title: r.title,
        clientName: r.clientName,
        propertyAddress: r.propertyAddress,
        hazardType: r.hazardType,
        waterCategory: r.waterCategory,
        description: r.description,
        status: r.status,
        createdAt: r.createdAt,
        updatedAt: r.updatedAt,
        rank: parseFloat(r.rank),
      })),
      totalCount,
      limit,
      offset,
      hasMore: offset + limit < totalCount,
    });
  } catch (error) {
    return fromException(request, error, { stage: "search" });
  }
}
