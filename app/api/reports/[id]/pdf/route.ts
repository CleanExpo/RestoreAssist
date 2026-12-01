import { NextRequest } from "next/server";
import { getServerSession } from "next-auth";
import { authOptions } from "@/lib/auth";
import { prisma } from "@/lib/prisma";
import { verifyReportReaderToken } from "@/lib/report-share/access";
import { applyRateLimit, getClientIp } from "@/lib/rate-limiter";
import { apiError, fromException } from "@/lib/api-errors";
import { resolveReportFinancialReach } from "@/lib/auth/assert-tenancy";
import { assertMoneyViewer, canSeeMoney } from "@/lib/auth/redact-money";
import { renderReportPdf } from "@/lib/reports/render-report-pdf";

/**
 * GET /api/reports/[id]/pdf
 * Generates and streams the IICRC-aligned PDF for a report.
 *
 * Auth modes:
 *   1. Authenticated user (contractor) — standard session auth
 *   2. Insurer share link — ?token=<insurerToken> query param (no login required).
 *      A link gets the client copy only (RA-8847), signed in or not.
 */
export async function GET(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> },
) {
  try {
    const { id } = await params;
    const { searchParams } = new URL(request.url);
    const shareToken = searchParams.get("token");

    let authorised = false;
    let viaShareLink = false;

    // Fetch session once; reused for both auth and rate-limit key
    const session = await getServerSession(authOptions);

    // Mode 1: insurer share token (no session required)
    if (shareToken) {
      const verified = await verifyReportReaderToken(shareToken);
      if (verified?.reportId === id) {
        authorised = true;
        viaShareLink = true;
      }
    }

    // Mode 2: authenticated session
    // RA-7769 / D-023: the PDF prints the Estimated Total Cost, so session
    // access follows the financial reach: the organisation widening stops at
    // MANAGER.
    // RA-8494: and never to a technician, even one who created the report.
    if (!authorised && session?.user?.id && (await canSeeMoney(session))) {
      const reach = await resolveReportFinancialReach(session);
      const owns = reach.ok
        ? await prisma.report.findFirst({
            where: { AND: [{ id }, reach.data] },
            select: { id: true },
          })
        : null;
      if (owns) authorised = true;
    }

    // RA-8494: a signed-in technician is refused as the money rule, not as a
    // dead session (a 401 makes many clients sign the user out); a share
    // token does not lift the rule for them (founder ruling 22/11).
    if (session?.user?.id) {
      const priceGate = await assertMoneyViewer(session);
      if (!priceGate.ok) {
        return apiError(request, {
          code: "FORBIDDEN",
          message: priceGate.reason,
          status: priceGate.status,
        });
      }
    }

    if (!authorised) {
      return apiError(request, {
        code: "UNAUTHORIZED",
        message: "Unauthorized",
        status: 401,
      });
    }

    // Rate limit: 10 PDFs per 5 minutes per user/IP to prevent DoS
    const rlKey = session?.user?.id ?? getClientIp(request);
    const rlError = await applyRateLimit(request, {
      windowMs: 5 * 60 * 1000,
      maxRequests: 10,
      prefix: "pdf",
      key: rlKey,
    });
    if (rlError) return rlError;

    // RA-8773: the rendering lives in lib/reports/render-report-pdf.ts, the
    // one renderer this route and the bulk ZIP route both call.
    const rendered = await renderReportPdf(id, { clientCopy: viaShareLink });

    if (!rendered.ok && rendered.reason === "not-found") {
      return apiError(request, {
        code: "NOT_FOUND",
        message: "Report not found",
        status: 404,
      });
    }

    // RA-1331: past 60 MB (MAX_REPORT_PDF_BYTES) the PDF is refused; the
    // function would likely run out of memory under concurrent generation.
    if (!rendered.ok) {
      console.warn(
        `[reports/pdf] PDF too large (${Math.round(rendered.sizeBytes / 1024 / 1024)} MB) for report ${id}`,
      );
      return apiError(request, {
        code: "VALIDATION",
        message:
          "This report is too large to generate inline. Please reduce the number of embedded photos and try again.",
        status: 413,
      });
    }
    const pdfBytes = rendered.bytes;

    const filename = `RestoreAssist-${rendered.reportNumber ?? id}.pdf`.replace(
      /[^a-zA-Z0-9.\-_]/g,
      "-",
    );

    // Stream via ReadableStream so Vercel can use chunked transfer encoding
    // rather than buffering the entire response body before sending.
    const stream = new ReadableStream({
      start(controller) {
        controller.enqueue(pdfBytes);
        controller.close();
      },
    });

    return new Response(stream, {
      status: 200,
      headers: {
        "Content-Type": "application/pdf",
        "Content-Disposition": `attachment; filename="${filename}"`,
        "Cache-Control": "no-store",
      },
    });
  } catch (error) {
    return fromException(request, error, { stage: "report-pdf" });
  }
}
