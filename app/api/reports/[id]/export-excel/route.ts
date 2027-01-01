import { MAKERS_TIME_ZONE, timeZoneReader } from "@/lib/reports/report-time-zone";
import { NextRequest, NextResponse } from "next/server";
import { getServerSession } from "next-auth";
import { authOptions } from "@/lib/auth";
import { prisma } from "@/lib/prisma";
import {
  generateSingleReportExcel,
  saveWorkbookAsBuffer,
} from "@/lib/excel-export";
import { resolveReportPricing } from "@/lib/pricing/report-pricing";
import { uploadExcelToCloudinary } from "@/lib/cloudinary";
import { format } from "date-fns";
import { apiError, fromException } from "@/lib/api-errors";
import { resolveReportFinancialReach } from "@/lib/auth/assert-tenancy";
import { ownRecords } from "@/lib/auth/own-records";
import { assertMoneyViewer } from "@/lib/auth/redact-money";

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
    // RA-8494: prices only for a caller who may see money (never a technician).
    const priceGate = await assertMoneyViewer(session);
    if (!priceGate.ok) {
      return apiError(request, {
        code: priceGate.status === 401 ? "UNAUTHORIZED" : "FORBIDDEN",
        message: priceGate.reason,
        status: priceGate.status,
      });
    }

    const { id } = await params;

    // RA-7769 / D-023: the export carries costEstimationData (and the estimate
    // on request), so it follows the financial reach: the organisation
    // widening stops at MANAGER. The excelReportUrl write below stays
    // creator-scoped.
    const reach = await resolveReportFinancialReach(session);
    if (!reach.ok) {
      return apiError(request, {
        code: "UNAUTHORIZED",
        message: reach.reason,
        status: reach.status,
      });
    }

    // Fetch report with all related data
    const report = await prisma.report.findFirst({
      where: { AND: [{ id }, reach.data] },
      include: {
        user: {
          select: {
            name: true,
            businessName: true,
            businessAddress: true,
            businessABN: true,
            businessPhone: true,
            businessEmail: true,
            // RA-8281 B1: the creator's own price list, for resolveReportPricing.
            pricingConfig: true,
            ...MAKERS_TIME_ZONE,
          },
        },
        client: {
          select: {
            name: true,
            email: true,
            phone: true,
            company: true,
            address: true,
            contactPerson: true,
            status: true,
          },
        },
      },
    });

    if (!report) {
      return apiError(request, {
        code: "NOT_FOUND",
        message: "Report not found",
        status: 404,
      });
    }

    // Parse query parameters for options
    const searchParams = request.nextUrl.searchParams;
    const includeScope = searchParams.get("includeScope") === "true";
    const includeEstimate = searchParams.get("includeEstimate") === "true";
    const includePhotos = searchParams.get("includePhotos") === "true";

    // Helper function to safely parse JSON
    const safeParse = (value: any) => {
      if (!value) return null;
      if (typeof value === "object") return value; // Already parsed
      if (typeof value === "string") {
        try {
          return JSON.parse(value);
        } catch {
          return value; // Return as string if parsing fails
        }
      }
      return value;
    };

    // Parse JSON fields back to objects
    const parsedReport = {
      ...report,
      psychrometricReadings: safeParse(report.psychrometricReadings),
      moistureReadings: safeParse(report.moistureReadings),
      propertyCover: safeParse(report.propertyCover),
      contentsCover: safeParse(report.contentsCover),
      liabilityCover: safeParse(report.liabilityCover),
      businessInterruption: safeParse(report.businessInterruption),
      additionalCover: safeParse(report.additionalCover),
      technicianReportAnalysis: safeParse(report.technicianReportAnalysis),
      tier1Responses: safeParse(report.tier1Responses),
      tier2Responses: safeParse(report.tier2Responses),
      tier3Responses: safeParse(report.tier3Responses),
      scopeOfWorksData: safeParse(report.scopeOfWorksData),
      costEstimationData: safeParse(report.costEstimationData),
      psychrometricAssessment: safeParse(report.psychrometricAssessment),
      scopeAreas: safeParse(report.scopeAreas),
      // Passed as stored: only stored-equipment-pricing.ts reads inside it.
      equipmentSelection: report.equipmentSelection,
    };

    // RA-8281 B1 class fix: stored equipment is priced from the report
    // business's CURRENT price list, never from the rate cached on each
    // selection. A business that cannot be confirmed gets no price list, so
    // every equipment rate reads "Rate not set" rather than a figure.
    const reportPricing = await resolveReportPricing(
      report.userId,
      report.user?.pricingConfig ?? null,
      report.createdAt,
    );

    // Generate Excel workbook
    const workbook = await generateSingleReportExcel(parsedReport, {
      includeScope,
      includeEstimate,
      includePhotos,
      timeZone: await timeZoneReader()(report),
      pricingConfig: reportPricing.ok ? reportPricing.pricingConfig : null,
    });

    // Save as buffer
    const buffer = await saveWorkbookAsBuffer(workbook);

    // Generate filename
    const reportNumber = report.reportNumber || report.id;
    const filename = `RestoreAssist_Report_${reportNumber}_${format(new Date(), "yyyy-MM-dd_HHmmss")}.xlsx`;

    // Upload to Cloudinary and save URL to database
    try {
      const cloudinaryUrl = await uploadExcelToCloudinary(
        buffer,
        filename,
        "excel-reports",
      );

      // Update report with Excel URL
      await prisma.report.updateMany({
        where: { id: report.id, ...(await ownRecords(session.user.id)) },
        data: { excelReportUrl: cloudinaryUrl },
      });
    } catch (cloudinaryError) {
      console.error(
        "[Excel Export] Failed to upload to Cloudinary:",
        cloudinaryError,
      );
      // Continue with file download even if Cloudinary upload fails
    }

    // Return file
    return new NextResponse(Buffer.from(buffer), {
      status: 200,
      headers: {
        "Content-Type":
          "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
        "Content-Disposition": `attachment; filename="${filename}"`,
        "Content-Length": buffer.length.toString(),
      },
    });
  } catch (error) {
    // RA-786: do not leak error.message to clients
    return fromException(request, error, { stage: "export-excel" });
  }
}
