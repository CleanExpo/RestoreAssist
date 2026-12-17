/**
 * GET /api/invoices/payments/by-client
 *
 * Days to pay and money owed, by client and by client type (private,
 * commercial, insurer you have an agreement with, other). Owners and managers
 * only (the same money gate as every invoice list), and only the invoices the
 * caller's business can read. Paid invoices from the last 12 months set the
 * speed; every invoice still owed sets the balance. Both reads are bounded.
 */
import { NextRequest, NextResponse } from "next/server";
import { getServerSession } from "next-auth";
import { authOptions } from "@/lib/auth";
import { prisma } from "@/lib/prisma";
import { apiError, fromException } from "@/lib/api-errors";
import { assertMoneyViewer } from "@/lib/auth/redact-money";
import { resolveInvoiceReach } from "@/lib/auth/assert-tenancy";
import {
  daysToPayByClient,
  type ClientInvoiceInput,
} from "@/lib/invoices/days-to-pay-by-client";

/** Hard cap per read. A business with more invoices than this sees its most recent ones. */
export const BY_CLIENT_READ_CAP = 2000;
const PAID_WINDOW_DAYS = 365;

const invoiceSelect = {
  status: true,
  invoiceDate: true,
  sentDate: true,
  dueDate: true,
  paidDate: true,
  amountDue: true,
  clientId: true,
  clientNameSnapshot: true,
  client: { select: { name: true, company: true, clientKind: true } },
} as const;

export async function GET(request: NextRequest) {
  const session = await getServerSession(authOptions);
  if (!session?.user?.id) {
    return apiError(request, {
      code: "UNAUTHORIZED",
      message: "Unauthorized",
      status: 401,
    });
  }
  const priceGate = await assertMoneyViewer(session);
  if (!priceGate.ok) {
    return apiError(request, {
      code: priceGate.status === 401 ? "UNAUTHORIZED" : "FORBIDDEN",
      message: priceGate.reason,
      status: priceGate.status,
    });
  }
  const reach = await resolveInvoiceReach(session);
  if (!reach.ok) {
    return apiError(request, {
      code: reach.status === 401 ? "UNAUTHORIZED" : "FORBIDDEN",
      message: reach.reason,
      status: reach.status,
    });
  }

  try {
    const since = new Date(Date.now() - PAID_WINDOW_DAYS * 86_400_000);
    const [paid, owed] = await Promise.all([
      prisma.invoice.findMany({
        where: { AND: [reach.data, { status: "PAID", paidDate: { gte: since } }] },
        select: invoiceSelect,
        orderBy: { paidDate: "desc" },
        take: BY_CLIENT_READ_CAP,
      }),
      prisma.invoice.findMany({
        where: {
          AND: [
            reach.data,
            { status: { in: ["SENT", "VIEWED", "PARTIALLY_PAID", "OVERDUE"] } },
          ],
        },
        select: invoiceSelect,
        orderBy: { dueDate: "asc" },
        take: BY_CLIENT_READ_CAP,
      }),
    ]);

    const toInput = (i: (typeof paid)[number]): ClientInvoiceInput => ({
      status: i.status,
      invoiceDate: i.invoiceDate,
      sentDate: i.sentDate,
      dueDate: i.dueDate,
      paidDate: i.paidDate,
      amountDue: i.amountDue,
      clientId: i.clientId,
      clientCompany: i.client?.company ?? null,
      clientName: i.client?.name ?? null,
      clientNameSnapshot: i.clientNameSnapshot,
      clientType: i.client?.clientKind ?? null,
    });

    const { clients, clientTypes } = daysToPayByClient(
      [...paid, ...owed].map(toInput),
    );
    return NextResponse.json({
      clients,
      clientTypes,
      paidWindowDays: PAID_WINDOW_DAYS,
      truncated: paid.length === BY_CLIENT_READ_CAP || owed.length === BY_CLIENT_READ_CAP,
    });
  } catch (error) {
    return fromException(request, error, { stage: "payments-by-client" });
  }
}
