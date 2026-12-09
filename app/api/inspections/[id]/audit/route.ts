import { NextRequest, NextResponse } from "next/server";
import { getServerSession } from "next-auth";
import { authOptions } from "@/lib/auth";
import { prisma } from "@/lib/prisma";
import { assertInspectionReadable } from "@/lib/auth/assert-tenancy";
import { apiError, fromException } from "@/lib/api-errors";
import { canSeeMoney, moneySafe } from "@/lib/auth/redact-money";
import { auditRowsFor } from "@/lib/auth/job-history-visibility";

type RouteContext = {
  params: Promise<{ id: string }>;
};

// GET - Get audit logs for a specific inspection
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
    const { searchParams } = new URL(request.url);

    const actionFilter = searchParams.get("action");
    const fromParam = searchParams.get("from");
    const toParam = searchParams.get("to");

    // D-023: the job's history is read with the organisation read reach.
    const readable = await assertInspectionReadable(session, id);

    if (!readable.ok) {
      return apiError(request, {
        code: "NOT_FOUND",
        message: "Inspection not found",
        status: 404,
      });
    }

    // Build dynamic where clause
    const where: {
      inspectionId: string;
      action?: { contains: string; mode: "insensitive" };
      timestamp?: { gte?: Date; lte?: Date };
    } = { inspectionId: id };

    if (actionFilter && actionFilter !== "all") {
      where.action = { contains: actionFilter, mode: "insensitive" };
    }

    if (fromParam || toParam) {
      where.timestamp = {};
      if (fromParam) {
        const from = new Date(fromParam);
        if (!isNaN(from.getTime())) where.timestamp.gte = from;
      }
      if (toParam) {
        const to = new Date(toParam);
        if (!isNaN(to.getTime())) where.timestamp.lte = to;
      }
    }

    // RA-8066: the same filter for the rows and the total, so neither tells a
    // caller without money that an invoice or payment event exists.
    const visible = auditRowsFor(where, await canSeeMoney(session));

    const [logs, total] = await Promise.all([
      prisma.auditLog.findMany({
        where: visible,
        orderBy: { timestamp: "desc" },
        take: 100,
      }),
      prisma.auditLog.count({ where: visible }),
    ]);

    // Show who made each entry by name (RA-7721). AuditLog has no user
    // relation, so look up only the people in these entries, names only.
    const userIds = [...new Set(logs.map((log) => log.userId))];
    const users = userIds.length
      ? await prisma.user.findMany({
          where: { id: { in: userIds } },
          select: { id: true, name: true },
        })
      : [];
    const nameById = new Map(users.map((u) => [u.id, u.name]));

    return NextResponse.json({
      // RA-8494: an audit row's JSON text can carry a price (a cost-estimate
      // total); the owner withholds it from a caller who may not see money.
      logs: await moneySafe(
        session,
        logs.map((log) => ({
          ...log,
          userName: nameById.get(log.userId) ?? null,
        })),
      ),
      total,
    });
  } catch (error) {
    return fromException(request, error, { stage: "inspection:audit" });
  }
}
