import { NextRequest, NextResponse } from "next/server";
import { getServerSession } from "next-auth";
import { authOptions } from "@/lib/auth";
import { prisma } from "@/lib/prisma";
import { withIdempotency } from "@/lib/idempotency";
import { apiError, fromException } from "@/lib/api-errors";
import { canLinkRecord } from "@/lib/auth/assert-tenancy";
import { ownRecords } from "@/lib/auth/own-records";
import { readOptionalBodyId } from "@/lib/auth/body-id";

const _DOC_TYPE_INVOICE = "RESTORATION_INVOICE";

/** GET: List restoration documents (optionally by reportId or documentType) */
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
    const reportId = searchParams.get("reportId");
    const documentType = searchParams.get("documentType");

    const where: Awaited<ReturnType<typeof ownRecords>> & {
      reportId?: string;
      documentType?: string;
    } = await ownRecords(session.user.id);
    if (reportId) where.reportId = reportId;
    if (documentType) where.documentType = documentType;

    // RA-1376: bounded list query (CLAUDE.md rule 4).
    const docs = await prisma.restorationDocument.findMany({
      where,
      orderBy: { createdAt: "desc" },
      select: {
        id: true,
        documentType: true,
        documentNumber: true,
        title: true,
        reportId: true,
        createdAt: true,
        updatedAt: true,
      },
      take: 50,
    });

    return NextResponse.json({ documents: docs });
  } catch (err) {
    return fromException(request, err, { stage: "load" });
  }
}

/** POST: Create a new restoration document */
export async function POST(request: NextRequest) {
  const session = await getServerSession(authOptions);
  if (!session?.user?.id) {
    return apiError(request, {
      code: "UNAUTHORIZED",
      message: "Unauthorized",
      status: 401,
    });
  }
  const userId = session.user.id;

  // RA-1266: prevents duplicate restoration-document rows on retry.
  return withIdempotency(request, userId, async (rawBody) => {
    try {
      let body: any;
      try {
        body = rawBody ? JSON.parse(rawBody) : {};
      } catch {
        return apiError(request, {
          code: "VALIDATION",
          message: "Invalid JSON body",
          status: 400,
        });
      }
      const { documentType, documentNumber, title, reportId, data } = body;

      if (!documentType || !documentNumber || data === undefined) {
        return apiError(request, {
          code: "VALIDATION",
          message: "documentType, documentNumber, and data are required",
          status: 400,
        });
      }

      // RA-8887 (same kind as RA-8886): reportId comes from the body and is
      // stored on a real foreign key. The caller must be able to link to that
      // report before anything is written.
      const reportRef = readOptionalBodyId(reportId, "reportId");
      if (!reportRef.ok) {
        return apiError(request, {
          code: "VALIDATION",
          message: reportRef.message,
          status: 400,
        });
      }
      const linkedReportId = reportRef.id;
      if (
        linkedReportId &&
        !(await canLinkRecord(session, "report", linkedReportId))
      ) {
        return apiError(request, {
          code: "NOT_FOUND",
          message: "Report not found",
          status: 404,
        });
      }

      const doc = await prisma.restorationDocument.create({
        data: {
          userId,
          reportId: linkedReportId ?? null,
          documentType: documentType,
          documentNumber: String(documentNumber),
          title: title || null,
          data: data as object,
        },
      });

      return NextResponse.json({ document: doc });
    } catch (err) {
      return fromException(request, err, { stage: "create" });
    }
  });
}
