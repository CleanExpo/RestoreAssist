import { NextRequest, NextResponse } from "next/server";
import { getServerSession } from "next-auth";
import { authOptions } from "@/lib/auth";
import { prisma } from "@/lib/prisma";
import { ownRecords } from "@/lib/auth/own-records";
import { withCurrentEquipment } from "@/lib/reports/report-equipment-response";
import { apiError, fromException } from "@/lib/api-errors";
import { moneySafe } from "@/lib/auth/redact-money";
import { claimTypeChangeRefusal } from "@/lib/claims/claim-profiles";
import { checkReportCustomer, customerMovedRefusal, isGone } from "@/lib/reports/report-customer";

export async function PATCH(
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
    const { section, data } = body;

    // Check if report exists and belongs to user
    const existingReport = await prisma.report.findFirst({
      where: {
        id: id,
        ...(await ownRecords(session.user.id)),
      },
    });

    if (!existingReport) {
      return apiError(request, {
        code: "NOT_FOUND",
        message: "Report not found",
        status: 404,
      });
    }

    // Map section names to database fields
    const sectionMappings: Record<string, Record<string, string>> = {
      "claim details": {
        clientName: "clientName",
        propertyAddress: "propertyAddress",
        insuranceType: "insuranceType",
        inspectionDate: "inspectionDate",
        reportNumber: "reportNumber",
      },
      assessment: {
        waterCategory: "waterCategory",
        waterClass: "waterClass",
        sourceOfWater: "sourceOfWater",
        affectedArea: "affectedArea",
        safetyHazards: "safetyHazards",
        structuralDamage: "structuralDamage",
        contentsDamage: "contentsDamage",
        hvacAffected: "hvacAffected",
        electricalHazards: "electricalHazards",
        microbialGrowth: "microbialGrowth",
      },
      "drying plan": {
        estimatedDryingTime: "estimatedDryingTime",
        targetHumidity: "targetHumidity",
        targetTemperature: "targetTemperature",
        dehumidificationCapacity: "dehumidificationCapacity",
        airmoversCount: "airmoversCount",
      },
    };

    const fieldMapping = sectionMappings[section.toLowerCase()];
    if (!fieldMapping) {
      return apiError(request, {
        code: "VALIDATION",
        message: `Unknown section: ${section}`,
        status: 400,
      });
    }

    // RA-8899 PR2: the claim type is fixed once the job is saved, so this
    // route never writes hazardType and refuses a change rather than drop it.
    const claimTypeRefusal = claimTypeChangeRefusal(
      existingReport.hazardType,
      data?.hazardType,
    );
    if (claimTypeRefusal) {
      return apiError(request, {
        code: "CONFLICT",
        message: claimTypeRefusal,
        status: 409,
        stage: "claim-type-fixed",
        fields: { hazardType: "fixed once the job is saved" },
      });
    }

    // Build update data object
    const updateData: any = {};

    Object.keys(data).forEach((key) => {
      if (fieldMapping[key]) {
        const dbField = fieldMapping[key];

        // Handle date fields
        if (dbField === "inspectionDate" && data[key]) {
          updateData[dbField] = new Date(data[key]);
        } else if (
          dbField === "affectedArea" ||
          dbField === "estimatedDryingTime" ||
          dbField === "targetHumidity" ||
          dbField === "targetTemperature" ||
          dbField === "dehumidificationCapacity"
        ) {
          updateData[dbField] = data[key] ? parseFloat(data[key]) : null;
        } else if (dbField === "airmoversCount") {
          updateData[dbField] = data[key] ? parseInt(data[key]) : null;
        } else if (dbField === "hvacAffected") {
          updateData[dbField] = Boolean(data[key]);
        } else {
          updateData[dbField] = data[key] || null;
        }
      }
    });

    const own = await ownRecords(session.user.id);
    const customer = await checkReportCustomer(request, existingReport, own, {
      clientName: updateData.clientName,
      shown: body.customerShown,
    });
    if (customer.refusal) return customer.refusal;

    // Update the report
    const updatedReport = await prisma.report
      .update({ where: { id, ...own, ...customer.where }, data: updateData })
      .catch((error: unknown) => {
        if (isGone(error)) return null;
        throw error;
      });
    if (!updatedReport) return customerMovedRefusal(request);

    return NextResponse.json({
      success: true,
      message: `${section} updated successfully`,
      // RA-8494: the saved report carries its money; a technician gets it without.
      report: await moneySafe(session, await withCurrentEquipment(updatedReport)),
    });
  } catch (error) {
    return fromException(request, error, { stage: "update-section" });
  }
}
