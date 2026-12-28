import { NextRequest, NextResponse } from "next/server";
import { Prisma } from "@prisma/client";
import { getServerSession } from "next-auth";
import { authOptions } from "@/lib/auth";
import { prisma } from "@/lib/prisma";
import { ownRecords } from "@/lib/auth/own-records";
import { applyRateLimit } from "@/lib/rate-limiter";
import { apiError, fromException } from "@/lib/api-errors";

export async function DELETE(request: NextRequest) {
  try {
    const session = await getServerSession(authOptions);

    if (!session?.user?.id) {
      return apiError(request, {
        code: "UNAUTHORIZED",
        message: "Sign in required",
        status: 401,
      });
    }

    const rateLimited = await applyRateLimit(request, {
      maxRequests: 10,
      prefix: "clients-bulk-delete",
      key: session.user.id,
    });
    if (rateLimited) return rateLimited;

    const body = await request.json();
    const { ids } = body;

    if (!ids || !Array.isArray(ids) || ids.length === 0) {
      return apiError(request, {
        code: "VALIDATION",
        message: "No client IDs provided",
        status: 400,
      });
    }

    if (ids.length > 100) {
      return apiError(request, {
        code: "VALIDATION",
        message: "Bulk delete is limited to 100 clients per request",
        status: 400,
      });
    }

    const clients = await prisma.client.findMany({
      where: {
        id: { in: ids },
        ...(await ownRecords(session.user.id)),
      },
      take: ids.length,
    });

    if (clients.length !== ids.length) {
      return apiError(request, {
        code: "NOT_FOUND",
        message: "Some clients not found or not authorized",
        status: 404,
      });
    }

    // The same rule as deleting one client. A report that lost its client would
    // carry their answers and notes to whoever is linked to it next.
    // The rows are held first, so a report can't be linked to one meanwhile.
    const mine = await ownRecords(session.user.id);
    const deletedCount = await prisma.$transaction(async (tx) => {
      await tx.$queryRaw(
        Prisma.sql`SELECT id FROM "Client" WHERE id IN (${Prisma.join(ids)}) ORDER BY id FOR UPDATE`,
      );
      if (await tx.report.count({ where: { clientId: { in: ids } } })) return null;
      return (await tx.client.deleteMany({ where: { id: { in: ids }, ...mine } })).count;
    });
    if (deletedCount === null) {
      return apiError(request, {
        code: "CONFLICT",
        message:
          "Some of these clients have reports, so they can't be deleted. Archive them instead.",
        status: 409,
      });
    }

    return NextResponse.json({
      message: `${deletedCount} clients deleted successfully`,
      deletedCount,
    });
  } catch (error) {
    return fromException(request, error, { stage: "clients-bulk-delete" });
  }
}
