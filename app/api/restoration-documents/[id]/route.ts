import { standardsWordingCountry } from "@/lib/documents/job-jurisdiction";
import { NextRequest, NextResponse } from "next/server";
import { getServerSession } from "next-auth";
import { authOptions } from "@/lib/auth";
import { prisma } from "@/lib/prisma";
import { apiError, fromException } from "@/lib/api-errors";
import { canLinkRecord } from "@/lib/auth/assert-tenancy";
import { ownRecords } from "@/lib/auth/own-records";
import { readOptionalBodyId } from "@/lib/auth/body-id";

/** GET: Fetch one restoration document */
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

    const { id } = await params;

    const doc = await prisma.restorationDocument.findFirst({
      where: { id, ...(await ownRecords(session.user.id)) },
      include: {
        user: { select: { organization: { select: { country: true } } } },
        report: { select: { inspection: { select: { propertyCountry: true } } } },
      },
    });

    if (!doc) {
      return apiError(request, {
        code: "NOT_FOUND",
        message: "Document not found",
        status: 404,
      });
    }

    const { user, report, ...document } = doc;
    const country = standardsWordingCountry(report?.inspection?.propertyCountry, user?.organization?.country);
    return NextResponse.json({ document, country });
  } catch (err) {
    return fromException(request, err, { stage: "load" });
  }
}

/** PUT: Update a restoration document */
export async function PUT(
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

    const { id } = await params;
    const body = await request.json();
    const { documentNumber, title, reportId, data } = body;

    const existing = await prisma.restorationDocument.findFirst({
      where: { id, ...(await ownRecords(session.user.id)) },
    });

    if (!existing) {
      return apiError(request, {
        code: "NOT_FOUND",
        message: "Document not found",
        status: 404,
      });
    }

    // RA-8887 (same kind as RA-8886): a new reportId comes from the body and
    // is stored on a real foreign key. Clearing it (empty value) stays allowed.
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

    const updateData: {
      documentNumber?: string;
      title?: string | null;
      reportId?: string | null;
      data?: object;
    } = {};
    if (documentNumber !== undefined)
      updateData.documentNumber = String(documentNumber);
    if (title !== undefined) updateData.title = title || null;
    if (linkedReportId !== undefined) updateData.reportId = linkedReportId;
    if (data !== undefined) updateData.data = data as object;

    const doc = await prisma.restorationDocument.update({
      where: { id, ...(await ownRecords(session.user.id)) },
      data: updateData,
    });

    return NextResponse.json({ document: doc });
  } catch (err) {
    return fromException(request, err, { stage: "update" });
  }
}

/** DELETE: Remove a restoration document */
export async function DELETE(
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

    const { id } = await params;

    const existing = await prisma.restorationDocument.findFirst({
      where: { id, ...(await ownRecords(session.user.id)) },
    });

    if (!existing) {
      return apiError(request, {
        code: "NOT_FOUND",
        message: "Document not found",
        status: 404,
      });
    }

    await prisma.restorationDocument.delete({
      where: { id, ...(await ownRecords(session.user.id)) },
    });
    return NextResponse.json({ success: true });
  } catch (err) {
    return fromException(request, err, { stage: "delete" });
  }
}
