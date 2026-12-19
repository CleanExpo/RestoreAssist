/**
 * Gap sweep 17/12/2026, item 1 — suggested labour and hire lines for a draft
 * invoice, from the linked job's site visits and hire units.
 *
 * GET /api/invoices/[id]/billable-suggestions
 *
 * Suggestions only: nothing is written. The owner or manager adds the lines
 * they want on the edit page. Prices are the business's own rates; a rate
 * that is not set comes back as null, never $0.
 *
 * Reach: a caller who may see money (assertMoneyViewer), on an invoice they
 * own (as GET /api/invoices/[id]), whose job they may invoice
 * (resolveInvoiceableJob). Any miss is a 404 that says nothing about which.
 */
import { NextRequest, NextResponse } from "next/server";
import { getServerSession } from "next-auth";
import { authOptions } from "@/lib/auth";
import { prisma } from "@/lib/prisma";
import { apiError, fromException } from "@/lib/api-errors";
import { assertMoneyViewer } from "@/lib/auth/redact-money";
import { resolveInvoiceableJob } from "@/lib/auth/assert-tenancy";
import { loadBillableSuggestions } from "@/lib/billable/load-suggestions";

const EMPTY = { lines: [], skipped: [], unitsStillOnSite: 0, jobLinked: false };

export async function GET(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> },
) {
  try {
    const session = await getServerSession(authOptions);
    if (!session?.user?.id) {
      return apiError(request, { code: "UNAUTHORIZED", message: "Unauthorized", status: 401 });
    }
    const priceGate = await assertMoneyViewer(session);
    if (!priceGate.ok) {
      return apiError(request, {
        code: priceGate.status === 401 ? "UNAUTHORIZED" : "FORBIDDEN",
        message: priceGate.reason,
        status: priceGate.status,
      });
    }
    const { id } = await params;
    const notFound = () => apiError(request, { code: "NOT_FOUND", message: "Invoice not found", status: 404 });

    const invoice = await prisma.invoice.findFirst({
      where: { id, userId: session.user.id },
      select: { id: true, reportId: true },
    });
    if (!invoice) return notFound();
    if (!invoice.reportId) return NextResponse.json({ data: EMPTY });

    const job = await prisma.inspection.findFirst({
      where: { reportId: invoice.reportId },
      select: { id: true },
    });
    if (!job) return NextResponse.json({ data: EMPTY });

    // The job must be one this caller may invoice; otherwise say nothing.
    const access = await resolveInvoiceableJob(session, job.id);
    if (!access.ok) return notFound();

    const suggestions = await loadBillableSuggestions({
      inspectionId: job.id,
      billingUserId: access.data.billingUserId,
      asAt: new Date(),
    });
    return NextResponse.json({ data: { ...suggestions, jobLinked: true } });
  } catch (error) {
    return fromException(request, error, { stage: "invoice-billable-suggestions" });
  }
}
