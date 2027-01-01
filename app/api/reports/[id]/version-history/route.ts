import { NextRequest, NextResponse } from "next/server";
import { getServerSession } from "next-auth";
import { authOptions } from "@/lib/auth";
import { Prisma } from "@prisma/client";
import { prisma } from "@/lib/prisma";
import { ownRecords } from "@/lib/auth/own-records";
import { reportCompletedAt } from "@/lib/analytics/report-period";
import { apiError, fromException } from "@/lib/api-errors";
import { moneySafe } from "@/lib/auth/redact-money";

// GET - Get version history for a report
export async function GET(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> },
) {
  try {
    const session = await getServerSession(authOptions);

    if (!session?.user?.id) {
      return apiError(request, {
        code: "UNAUTHORIZED",
        message: "Unauthorized",
        status: 401,
      });
    }

    const user = await prisma.user.findUnique({
      where: { id: session.user.id },
    });

    if (!user) {
      return apiError(request, {
        code: "NOT_FOUND",
        message: "User not found",
        status: 404,
      });
    }

    const { id } = await params;

    const report = await prisma.report.findUnique({
      where: { id, ...(await ownRecords(user.id)) },
    });

    if (!report) {
      return apiError(request, {
        code: "NOT_FOUND",
        message: "Report not found",
        status: 404,
      });
    }

    const versionHistory = report.versionHistory
      ? JSON.parse(report.versionHistory)
      : [
          {
            version: report.reportVersion || 1,
            date: report.createdAt,
            action: "Initial creation",
            changedBy: user.name || user.email,
          },
        ];

    // RA-8494: a change entry for a money field ({ field, from, to }) is money.
    return NextResponse.json({ versionHistory: await moneySafe(session, versionHistory) });
  } catch (error) {
    return fromException(request, error, { stage: "version-history-get" });
  }
}

// POST - Add version history entry
export async function POST(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> },
) {
  try {
    const session = await getServerSession(authOptions);

    if (!session?.user?.id) {
      return apiError(request, {
        code: "UNAUTHORIZED",
        message: "Unauthorized",
        status: 401,
      });
    }

    const user = await prisma.user.findUnique({
      where: { id: session.user.id },
    });

    if (!user) {
      return apiError(request, {
        code: "NOT_FOUND",
        message: "User not found",
        status: 404,
      });
    }

    const { id } = await params;
    const { action, changes } = await request.json();

    const own = { id, ...(await ownRecords(user.id)) };
    // Read and added to under a lock, so that two entries saved at the same
    // moment both stay, and nothing else saved meanwhile is written back.
    const added = await prisma.$transaction(async (tx) => {
      await tx.$queryRaw(Prisma.sql`SELECT "id" FROM "Report" WHERE "id" = ${id} FOR UPDATE`);
      const report = await tx.report.findUnique({ where: own });
      if (!report) return null;

      const currentVersion = report.reportVersion || 1;
      const newVersion = currentVersion + 1;

      const existingHistory = report.versionHistory
        ? JSON.parse(report.versionHistory)
        : [];

      const newEntry = {
        version: newVersion,
        date: new Date().toISOString(),
        action: action || "Report regenerated",
        changes: changes || [],
        changedBy: user.name || user.email,
      };

      const updatedHistory = [...existingHistory, newEntry];

      await tx.report.update({
        where: own,
        data: {
          versionHistory: JSON.stringify(updatedHistory),
          reportVersion: newVersion,
          lastEditedBy: user.id,
          lastEditedAt: new Date(),
          // Finished without a date, or with only the one it was due: keep the
          // one its figures go by.
          completionDate: reportCompletedAt(report) ?? report.completionDate,
        },
      });
      return { updatedHistory, newVersion };
    });

    if (!added) {
      return apiError(request, {
        code: "NOT_FOUND",
        message: "Report not found",
        status: 404,
      });
    }
    const { updatedHistory, newVersion } = added;
    return NextResponse.json({
      versionHistory: await moneySafe(session, updatedHistory),
      newVersion,
    });
  } catch (error) {
    return fromException(request, error, { stage: "version-history-post" });
  }
}
