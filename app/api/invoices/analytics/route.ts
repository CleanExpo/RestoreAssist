import { NextRequest, NextResponse } from "next/server";
import { getServerSession } from "next-auth";
import type { Prisma } from "@prisma/client";
import { authOptions } from "@/lib/auth";
import { prisma } from "@/lib/prisma";
import {
  EXCLUDED_FROM_REVENUE,
  OUTSTANDING_STATUSES,
} from "@/lib/invoice-status";
import { apiError, fromException } from "@/lib/api-errors";
import { resolveTotalsReach } from "@/lib/auth/assert-tenancy";
import { assertMoneyViewer } from "@/lib/auth/redact-money";
import { billingPlace } from "@/lib/invoices/billing-day";
import { topCustomers } from "@/lib/invoices/top-customers";
import { dayIn, startOfDayIn } from "@/lib/locale/zoned-day";

const MONTHLY_BUCKETS = 13;
const TOP_CLIENTS = 5;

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
    // RA-8494: prices only for a caller who may see money (never a technician).
    const priceGate = await assertMoneyViewer(session);
    if (!priceGate.ok) {
      return apiError(request, {
        code: priceGate.status === 401 ? "UNAUTHORIZED" : "FORBIDDEN",
        message: priceGate.reason,
        status: priceGate.status,
      });
    }

    const reach = await resolveTotalsReach<Prisma.InvoiceWhereInput>(
      session,
      "read-financial",
    );
    if (!reach.ok) {
      return apiError(request, {
        code: "UNAUTHORIZED",
        message: reach.reason,
        status: reach.status,
      });
    }
    const all = reach.data;

    // Days and months are the business's own, whatever zone the server keeps.
    const { timeZone, currency } = await billingPlace(session.user.id);
    // Amounts are in the currency the business bills in. One that moved country
    // has invoices in both, which don't add up, so the screen says what is out.
    const where = { ...all, currency };
    const today = dayIn(new Date(), timeZone);
    const [year, month, day] = today.split("-").map(Number);
    /** The moment the month so many months back began. */
    const monthStart = (back: number) =>
      startOfDayIn(new Date(Date.UTC(year, month - 1 - back, 1)).toISOString().slice(0, 10), timeZone);
    const startOfToday = startOfDayIn(today, timeZone);
    const firstDayOfMonth = monthStart(0);
    const firstDayOfNextMonth = monthStart(-1);

    // One moment for everything on the screen, so an invoice saved meanwhile
    // can't be in one figure and missing from another.
    const answer = await prisma.$transaction(async (tx) => {
    const [
      totalRevenueResult,
      outstandingResult,
      draftTotalResult,
      paidThisMonthResult,
      overdueResult,
      statusCountRows,
      currencyRows,
    ] = await Promise.all([
      tx.invoice.aggregate({
        where: {
          ...where,
          status: { notIn: [...EXCLUDED_FROM_REVENUE] },
        },
        _sum: { totalIncGST: true },
      }),
      tx.invoice.aggregate({
        where: {
          ...where,
          amountDue: { gt: 0 },
          status: { in: [...OUTSTANDING_STATUSES] },
        },
        _sum: { amountDue: true },
      }),
      tx.invoice.aggregate({
        where: {
          ...where,
          status: "DRAFT",
        },
        _sum: { totalIncGST: true },
      }),
      // Money received in the month, by the day it came: an invoice paid in two
      // parts counts in two months. A credit note isn't money.
      tx.invoicePayment.aggregate({
        where: {
          paymentDate: {
            gte: firstDayOfMonth,
            lt: firstDayOfNextMonth,
          },
          invoice: {
            ...where,
            status: { notIn: [...EXCLUDED_FROM_REVENUE, "REFUNDED"] },
          },
        },
        _sum: { amount: true },
      }),
      tx.invoice.aggregate({
        where: {
          ...where,
          dueDate: { lt: startOfToday },
          amountDue: { gt: 0 },
          status: { in: [...OUTSTANDING_STATUSES] },
        },
        _sum: { amountDue: true },
      }),
      tx.invoice.groupBy({
        by: ["status"],
        where: all,
        _count: { _all: true },
      }),
      tx.invoice.groupBy({
        by: ["currency"],
        where: { ...all, status: { notIn: [...EXCLUDED_FROM_REVENUE] } },
        _count: { _all: true },
      }),
    ]);

    // How late what is owed is, in whole days, over every invoice.
    /** The moment the day so many days ago began. */
    const daysAgo = (days: number) =>
      startOfDayIn(new Date(Date.UTC(year, month - 1, day - days)).toISOString().slice(0, 10), timeZone);
    const owed = { ...where, amountDue: { gt: 0 }, status: { in: [...OUTSTANDING_STATUSES] } };
    const lateness: { label: string; dueDate: { gte?: Date; lt: Date } }[] = [
      { label: "< 30 days", dueDate: { gte: daysAgo(29), lt: startOfToday } },
      { label: "30–60 days", dueDate: { gte: daysAgo(60), lt: daysAgo(29) } },
      { label: "61–90 days", dueDate: { gte: daysAgo(90), lt: daysAgo(60) } },
      { label: "90+ days", dueDate: { lt: daysAgo(90) } },
    ];
    const [ageing, invoicedRows, owedRows] = await Promise.all([
      Promise.all(
        lateness.map(async ({ label, dueDate }) => {
          const { _sum, _count } = await tx.invoice.aggregate({
            where: { ...owed, dueDate },
            _sum: { amountDue: true },
            _count: true,
          });
          return { label, count: _count, amount: _sum.amountDue ?? 0 };
        }),
      ),
      // One row for each way a customer was written down.
      tx.invoice.groupBy({
        by: ["clientId", "customerEmail", "customerName"],
        where: { ...where, status: { notIn: [...EXCLUDED_FROM_REVENUE] } },
        _sum: { totalIncGST: true },
        _count: { _all: true },
        _max: { createdAt: true },
      }),
      tx.invoice.groupBy({
        by: ["clientId", "customerEmail", "customerName"],
        where: owed,
        _sum: { amountDue: true },
      }),
    ]);
    const topClients = topCustomers(
      invoicedRows.map(({ _sum, _count, _max, ...who }) => ({
        ...who,
        invoiced: _sum.totalIncGST ?? 0,
        count: _count._all,
        latest: _max.createdAt,
      })),
      owedRows.map(({ _sum, ...who }) => ({ ...who, owed: _sum.amountDue ?? 0 })),
      TOP_CLIENTS,
    );

    const totalRevenue = totalRevenueResult._sum.totalIncGST ?? 0;
    const outstanding = outstandingResult._sum.amountDue ?? 0;
    const draftTotal = draftTotalResult._sum.totalIncGST ?? 0;
    const paidThisMonthTotal = paidThisMonthResult._sum.amount ?? 0;
    const overdue = overdueResult._sum.amountDue ?? 0;
    const statusCounts = Object.fromEntries(
      statusCountRows.map((row) => [row.status, row._count._all]),
    );

    // Monthly revenue for the last 12 months: this month, then back, with the
    // oldest month starting twelve months ago to the day. One exact aggregate
    // per month rather than raw SQL, so tenancy stays in the one reach filter.
    const twelveMonthsAgo = startOfDayIn(
      new Date(Date.UTC(year - 1, month - 1, day)).toISOString().slice(0, 10),
      timeZone,
    );
    const months = Array.from({ length: MONTHLY_BUCKETS }, (_, back) => ({
      month: new Date(Date.UTC(year, month - 1 - back, 1)).toISOString().slice(0, 7),
      gte: back === MONTHLY_BUCKETS - 1 ? twelveMonthsAgo : monthStart(back),
      lt: monthStart(back - 1),
    }));
    const monthlyTotals = await Promise.all(
      months.map(({ gte, lt }) =>
        tx.invoice.aggregate({
          where: {
            ...where,
            status: { notIn: [...EXCLUDED_FROM_REVENUE] },
            invoiceDate: { gte, lt },
          },
          _sum: { totalIncGST: true },
          _count: true,
        }),
      ),
    );

    const monthlyRevenueFormatted = months.flatMap(({ month }, i) =>
      monthlyTotals[i]._count > 0
        ? [
            {
              month,
              revenue: monthlyTotals[i]._sum.totalIncGST ?? 0,
              count: monthlyTotals[i]._count,
            },
          ]
        : [],
    );

    return {
      stats: {
        totalRevenue,
        outstanding,
        overdue,
        paidThisMonth: paidThisMonthTotal,
        draftTotal,
      },
      statusCounts,
      monthlyRevenue: monthlyRevenueFormatted,
      ageing,
      topClients,
      currency,
      otherCurrencies: currencyRows.map((row) => row.currency).filter((other) => other !== currency),
    };
    }, { isolationLevel: "RepeatableRead", maxWait: 10_000, timeout: 30_000 });
    return NextResponse.json(answer);
  } catch (error: any) {
    console.error("Error fetching invoice analytics:", error);
    return fromException(request, error, { stage: "analytics" });
  }
}
