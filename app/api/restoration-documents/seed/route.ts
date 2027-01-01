import { standardsWordingCountry } from "@/lib/documents/job-jurisdiction";
import { NextRequest, NextResponse } from "next/server";
import { getServerSession } from "next-auth";
import { authOptions } from "@/lib/auth";
import { prisma } from "@/lib/prisma";
import { ownRecords } from "@/lib/auth/own-records";
import { apiError, fromException } from "@/lib/api-errors";
import { moneySafe } from "@/lib/auth/redact-money";
/**
 * GET: Return profile (business) + optional report data for auto-filling
 * the Restoration Tax Invoice. Query: ?reportId=xxx
 */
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

    const user = await prisma.user.findUnique({
      where: { id: session.user.id },
      select: {
        organization: { select: { country: true } },
        businessName: true,
        businessAddress: true,
        businessABN: true,
        businessPhone: true,
        businessEmail: true,
      },
    });

    const profile = {
      companyName: user?.businessName || "",
      businessAddress: user?.businessAddress || "",
      abn: user?.businessABN || "",
      phone: user?.businessPhone || "",
      email: user?.businessEmail || "",
    };

    let report: {
      clientName: string;
      propertyAddress: string;
      clientContact?: string;
      insurerName?: string;
      claimReferenceNumber?: string;
      incidentDate?: string;
      waterCategory?: string;
      waterClass?: string;
      sourceOfWater?: string;
      affectedArea?: string;
      costEstimationData?: unknown;
    } | null = null;

    let country = standardsWordingCountry(user?.organization?.country);
    if (reportId) {
      const r = await prisma.report.findFirst({
        where: { id: reportId, ...(await ownRecords(session.user.id)) },
        include: { client: true, inspection: { select: { propertyCountry: true } } },
      });
      if (r) {
        country = standardsWordingCountry(r.inspection?.propertyCountry, country);
        report = {
          clientName: r.client?.name ?? r.clientName,
          propertyAddress: r.propertyAddress,
          clientContact: (r as any).clientContact ?? undefined,
          insurerName: r.insurerName ?? undefined,
          claimReferenceNumber: r.claimReferenceNumber ?? undefined,
          incidentDate: r.incidentDate
            ? new Date(r.incidentDate).toISOString().slice(0, 10)
            : undefined,
          waterCategory: r.waterCategory ?? undefined,
          waterClass: r.waterClass ?? undefined,
          sourceOfWater: r.sourceOfWater ?? undefined,
          affectedArea:
            r.affectedArea != null ? String(r.affectedArea) : undefined,
          costEstimationData: r.costEstimationData
            ? (JSON.parse(r.costEstimationData) as unknown)
            : undefined,
        };
      }
    }

    const nextInvNum =
      (await prisma.restorationDocument
        .count({
          where: {
            userId: session.user.id,
            documentType: "RESTORATION_INVOICE",
          },
        })
        .then((c) => c + 1)) || 1;
    const year = new Date().getFullYear();
    const suggestedInvoiceNumber = `INV-${year}-${String(nextInvNum).padStart(4, "0")}`;

    const today = new Date().toISOString().slice(0, 10);
    const dueDate = new Date();
    dueDate.setDate(dueDate.getDate() + 7);
    const dueDateStr = dueDate.toISOString().slice(0, 10);

    // RA-8494: the seeded report carries its cost estimation; a technician gets it without.
    return NextResponse.json(await moneySafe(session, {
      country,
      profile,
      report,
      suggestedInvoiceNumber,
      defaultInvDate: today,
      defaultDueDate: dueDateStr,
    }));
  } catch (error) {
    return fromException(request, error, {
      stage: "restoration-documents/seed:get",
    });
  }
}
