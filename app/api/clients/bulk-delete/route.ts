import { NextRequest, NextResponse } from "next/server";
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

    // RA-9215: an insurer's tax invoice is a record the business must keep.
    const insurerInvoice = await prisma.insurerIssuedInvoice.findFirst({
      where: { userId: session.user.id, clientId: { in: ids } },
      select: { id: true },
    });
    if (insurerInvoice) {
      return apiError(request, {
        code: "CONFLICT",
        message: "One or more of these clients has recorded insurer invoices. Nothing was deleted. Please archive instead.",
        status: 409,
      });
    }

    await prisma.client.deleteMany({
      where: {
        id: { in: ids },
        ...(await ownRecords(session.user.id)),
      },
    });

    return NextResponse.json({
      message: `${ids.length} clients deleted successfully`,
      deletedCount: ids.length,
    });
  } catch (error) {
    return fromException(request, error, { stage: "clients-bulk-delete" });
  }
}
