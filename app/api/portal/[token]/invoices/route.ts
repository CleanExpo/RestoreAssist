/**
 * GET /api/portal/[token]/invoices
 *
 * The homeowner's outstanding invoices for this job, so the portal can show
 * "Amount owing" with a link to pay (founder, 17/12/2026). Each item links to
 * the invoice's own public page, which carries the Pay now button and the
 * restorer's own payment account. Only invoices that were sent, still owe
 * money and have an unexpired public link are listed; nothing else about
 * them is returned.
 */

import { NextRequest, NextResponse } from "next/server";
import { verifyPortalToken } from "@/lib/portal-token";
import { prisma } from "@/lib/prisma";
import { applyRateLimit } from "@/lib/rate-limiter";
import { apiError, fromException } from "@/lib/api-errors";
import { isPublicTokenValid } from "@/lib/invoices/public-token";

const MAX_PORTAL_INVOICES = 10;
const OWING_STATUSES = ["SENT", "VIEWED", "PARTIALLY_PAID", "OVERDUE"] as const;

export interface PortalInvoiceItem {
  invoiceNumber: string;
  amountDue: number;
  currency: string;
  payPath: string;
}

export async function GET(
  request: NextRequest,
  { params }: { params: Promise<{ token: string }> },
) {
  try {
    const rateLimited = await applyRateLimit(request, {
      maxRequests: 60,
      windowMs: 15 * 60 * 1000,
      prefix: "portal-token-invoices",
    });
    if (rateLimited) return rateLimited;

    const { token } = await params;
    const verified = verifyPortalToken(token);
    if (!verified) {
      return apiError(request, { code: "UNAUTHORIZED", message: "expired", status: 401 });
    }

    const inspection = await prisma.inspection.findUnique({
      where: { id: verified.inspectionId },
      select: { report: { select: { id: true } } },
    });
    const reportId = inspection?.report?.id;
    if (!reportId) return NextResponse.json({ invoices: [] });

    const rows = await prisma.invoice.findMany({
      where: {
        reportId,
        status: { in: [...OWING_STATUSES] },
        amountDue: { gt: 0 },
        publicToken: { not: null },
      },
      select: {
        invoiceNumber: true,
        amountDue: true,
        currency: true,
        publicToken: true,
        publicTokenExpiresAt: true,
      },
      orderBy: { invoiceDate: "asc" },
      take: MAX_PORTAL_INVOICES,
    });

    const invoices: PortalInvoiceItem[] = rows
      .filter((r) => isPublicTokenValid(r, r.publicToken).valid)
      .map((r) => ({
        invoiceNumber: r.invoiceNumber,
        amountDue: r.amountDue,
        currency: r.currency,
        payPath: `/invoices/public/${encodeURIComponent(r.publicToken as string)}`,
      }));

    return NextResponse.json({ invoices });
  } catch (err) {
    return fromException(request, err, { stage: "portal-invoices" });
  }
}
