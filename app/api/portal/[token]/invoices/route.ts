/**
 * GET /api/portal/[token]/invoices
 *
 * The homeowner's outstanding invoices for this job, so the portal can show
 * "Amount owing" with a link to pay (founder, 17/12/2026). Each item links to
 * the invoice's own public page, which carries the Pay now button and the
 * restorer's own payment account. Only invoices that were sent, still owe
 * money and have an unexpired public link are listed; nothing else about
 * them is returned.
 *
 * Only invoices addressed to this job's client are listed. One job can be
 * billed to several payers (the insurer, and the homeowner's excess), and an
 * invoice's page shows its payer's name, email and address. The address on the
 * invoice decides, not its clientId: a hand-made invoice can carry the job's
 * client and be addressed to someone else.
 *
 * The link is checked the way every other portal route checks it: the account
 * links clients are sent today first, the older signed links second. Staff who
 * may not see prices and open the link while signed in get an empty list
 * (D-023, founder ruling 22/11/2026).
 */

import { NextRequest, NextResponse } from "next/server";
import { getServerSession } from "next-auth";
import { authOptions } from "@/lib/auth";
import { canSeeMoney } from "@/lib/auth/redact-money";
import { resolvePortalAccess } from "@/lib/portal/resolve-portal-inspection";
import { prisma } from "@/lib/prisma";
import { applyRateLimit } from "@/lib/rate-limiter";
import { apiError, fromException } from "@/lib/api-errors";
import { OUTSTANDING_STATUSES } from "@/lib/invoice-status";
import { isPublicTokenValid } from "@/lib/invoices/public-token";

const MAX_PORTAL_INVOICES = 10;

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
    const resolved = await resolvePortalAccess(token);
    if (resolved.kind === "invalid") {
      return apiError(request, { code: "UNAUTHORIZED", message: "expired", status: 401 });
    }

    // A good link to a job that is not ready yet owes nothing.
    if (resolved.kind === "unready") return NextResponse.json({ invoices: [] });

    const session = await getServerSession(authOptions);
    const signedInStaff = Boolean(session?.user?.id) && session?.user?.userType !== "client";
    if (signedInStaff && !(await canSeeMoney(session))) {
      return NextResponse.json({ invoices: [] });
    }

    const inspection = await prisma.inspection.findUnique({
      where: { id: resolved.inspectionId },
      select: { report: { select: { id: true, client: { select: { email: true } } } } },
    });
    const reportId = inspection?.report?.id;
    const clientEmail = inspection?.report?.client?.email;
    if (!reportId || !clientEmail?.trim()) return NextResponse.json({ invoices: [] });

    const rows = await prisma.invoice.findMany({
      where: {
        reportId,
        customerEmail: { equals: clientEmail, mode: "insensitive" },
        status: { in: [...OUTSTANDING_STATUSES] },
        amountDue: { gt: 0 },
        publicToken: { not: null },
      },
      select: {
        invoiceNumber: true,
        customerEmail: true,
        amountDue: true,
        currency: true,
        publicToken: true,
        publicTokenExpiresAt: true,
      },
      orderBy: { invoiceDate: "asc" },
      take: MAX_PORTAL_INVOICES,
    });

    const invoices: PortalInvoiceItem[] = rows
      // Again here: the database's case-blind match reads "_" as any character.
      .filter((r) => r.customerEmail.toLowerCase() === clientEmail.toLowerCase())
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
