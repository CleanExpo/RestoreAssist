import { NextRequest, NextResponse } from "next/server";
import { getServerSession } from "next-auth";
import { authOptions } from "@/lib/auth";
import { prisma } from "@/lib/prisma";
import { apiError, fromException } from "@/lib/api-errors";
import { resolveReportFinancialReach } from "@/lib/auth/assert-tenancy";
import { hasActiveSubscription } from "@/lib/billing/subscription-gate";
import { isLicenceEnforcedNow } from "@/lib/licence/licence";
import { assertMoneyViewer } from "@/lib/auth/redact-money";

/**
 * GET /api/reports/[id]/download
 *
 * RA-7003 Wave 1: this route previously built its own ad-hoc pdf-lib document
 * (~1,300 lines) that skipped the IICRC generator entirely — no branding, no
 * floor-plan pages, no photo grid, no narrative. The canonical artifact-aware
 * exporter is /api/reports/[id]/pdf (IICRC layout + org branding + sketch
 * pages + captioned photo grid). This route now keeps its own contract —
 * session auth + active-subscription gate + ownership — and delegates the
 * rendering there, so there is exactly one client-facing PDF pipeline.
 */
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

    const sessionUser = await prisma.user.findUnique({
      where: { id: session.user.id },
      select: { id: true, subscriptionStatus: true },
    });
    if (!sessionUser) {
      return apiError(request, {
        code: "NOT_FOUND",
        message: "User not found",
        status: 404,
      });
    }
    // A self-hosted copy has a licence instead of a plan, and export is always
    // allowed there (founder ruling 17/12/2026).
    if (!isLicenceEnforcedNow() && !(await hasActiveSubscription(session.user.id))) {
      return apiError(request, {
        code: "FORBIDDEN",
        message: "Active subscription required",
        status: 402,
      });
    }

    const { id } = await params;

    // RA-7769 / D-023: the download is the PDF, which prints the Estimated
    // Total Cost, so it follows the financial reach: the organisation
    // widening stops at MANAGER.
    const reach = await resolveReportFinancialReach(session);
    if (!reach.ok) {
      return apiError(request, {
        code: "UNAUTHORIZED",
        message: reach.reason,
        status: reach.status,
      });
    }
    const owns = await prisma.report.findFirst({
      where: { AND: [{ id }, reach.data] },
      select: { id: true },
    });
    if (!owns) {
      return apiError(request, {
        code: "NOT_FOUND",
        message: "Report not found",
        status: 404,
      });
    }

    // 307 preserves the session cookie; the pdf route re-authorises and
    // rate-limits (10 per 5 min) before streaming the branded IICRC PDF.
    // RA-8973: the Location stays relative. Behind the production proxy
    // request.url carries the internal host, and NextResponse.redirect only
    // takes an absolute URL.
    return new NextResponse(null, {
      status: 307,
      headers: { Location: `/api/reports/${encodeURIComponent(id)}/pdf` },
    });
  } catch (error) {
    return fromException(request, error, { stage: "reports/download" });
  }
}
