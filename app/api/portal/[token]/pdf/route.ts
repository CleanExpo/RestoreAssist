import { NextRequest, NextResponse } from "next/server";
import { resolvePortalAccess } from "@/lib/portal/resolve-portal-inspection";
import { prisma } from "@/lib/prisma";
import { applyRateLimit } from "@/lib/rate-limiter";
import { generateConsumerReportPdf } from "@/lib/portal/consumer-report";
import { portalReportRelease } from "@/lib/portal/report-release";
import {
  WORKSPACE_OWNER_SELECT,
  workspaceBusiness,
} from "@/lib/reports/workspace-business";

// Public token downloads intentionally exclude reviewer-only classifications,
// environmental measurements and raw moisture readings.
export async function GET(
  request: NextRequest,
  { params }: { params: Promise<{ token: string }> },
) {
  const rateLimited = await applyRateLimit(request, {
    maxRequests: 30,
    windowMs: 15 * 60 * 1000,
    prefix: "portal-token-pdf",
  });
  if (rateLimited) return rateLimited;

  const { token } = await params;
  // Account tokens first, HMAC second (RA-4861). A valid ClientPortalAccount
  // on a DRAFT / missing report is unfinished — not expired (RA-7575).
  const resolved = await resolvePortalAccess(token);
  if (resolved.kind === "invalid") {
    return NextResponse.json(
      { error: "Link has expired or is invalid" },
      { status: 401 },
    );
  }
  if (resolved.kind === "unready") {
    return NextResponse.json(
      { error: "Report is not yet ready for download" },
      { status: 400 },
    );
  }

  const inspection = await prisma.inspection.findUnique({
    where: { id: resolved.inspectionId },
    select: {
      inspectionNumber: true,
      propertyAddress: true,
      inspectionDate: true,
      status: true,
      technicianName: true,
      affectedAreas: {
        orderBy: { createdAt: "asc" },
        take: 100,
        select: { id: true },
      },
      scopeItems: {
        where: { isSelected: true },
        orderBy: { createdAt: "asc" },
        take: 200,
        select: { id: true },
      },
      report: {
        select: {
          id: true,
          workspaceId: true,
          title: true,
          status: true,
          user: {
            select: { businessName: true, name: true, ...WORKSPACE_OWNER_SELECT },
          },
        },
      },
    },
  });

  if (!inspection) {
    return NextResponse.json({ error: "Inspection not found" }, { status: 404 });
  }
  if (inspection.report?.status !== "COMPLETED") {
    return NextResponse.json(
      { error: "Report is not yet ready for download" },
      { status: 400 },
    );
  }

  const report = inspection.report;
  // The business's payment rule decides when the client gets the report.
  const release = await portalReportRelease(report);
  if (release.held) {
    return NextResponse.json(
      { error: release.message, payUrl: release.payUrl },
      { status: 402, headers: { "Cache-Control": "no-store" } },
    );
  }
  const pdfBytes = await generateConsumerReportPdf({
    title: report.title,
    inspectionNumber: inspection.inspectionNumber,
    propertyAddress: inspection.propertyAddress,
    status: inspection.status,
    attendanceDate: inspection.inspectionDate,
    affectedAreaCount: inspection.affectedAreas.length,
    scopeItemCount: inspection.scopeItems.length,
    // RA-7727: the workspace owner's business, whoever wrote the report.
    contractorName:
      workspaceBusiness(report.user).businessName ?? report.user.name,
  });

  const filename = `client-report-${inspection.inspectionNumber}.pdf`.replace(
    /[^a-zA-Z0-9.\-_]/g,
    "-",
  );
  return new NextResponse(Buffer.from(pdfBytes), {
    headers: {
      "Content-Type": "application/pdf",
      "Content-Disposition": `attachment; filename="${filename}"`,
      "Cache-Control": "no-store",
    },
  });
}
