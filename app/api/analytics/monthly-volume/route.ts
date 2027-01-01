import { ownRecords } from "@/lib/auth/own-records";
import { NextRequest, NextResponse } from "next/server";
import { getServerSession } from "next-auth";
import { authOptions } from "@/lib/auth";
import { prisma } from "@/lib/prisma";
import { apiError, fromException } from "@/lib/api-errors";
import { moneySafe } from "@/lib/auth/redact-money";
import { calendarDay, cents, shownPercent, reportCompletedAt, reportRevenue } from "@/lib/analytics/report-period";
import { analyticsTarget, everyRow, askedFilters, askedNumber, readAsOf } from "@/lib/analytics/report-query";

interface MonthlyData {
  month: string;
  monthLabel: string;
  reports: number;
  revenue: number;
  completed: number;
  pending: number;
}

/**
 * GET /api/analytics/monthly-volume
 * The months have a window of their own: the last `months` of them, this one
 * included. A person, hazard and status narrow them; a date range is not read,
 * and the page sends none.
 */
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

    const { searchParams } = new URL(request.url);
    // RA-1307 — cap months so ?months=1e9 doesn't aggregate over a gigantic
    // range. Clamp to [1, 60] — 5 years of monthly data is the practical ceiling.
    const months = askedNumber(searchParams, "months", { otherwise: 12, most: 60 });
    const target = await analyticsTarget(session.user.id, searchParams.get("userId"));
    if (!target.ok) return apiError(request, target);
    const filters = askedFilters(searchParams);
    if (!filters || months === null) {
      return apiError(request, {
        code: "VALIDATION",
        message: filters
          ? "months must be a whole number above 0"
          : "Choose a listed status, and give each filter once, with a value",
        status: 400,
      });
    }

    // Calculate date range
    const dayOf = calendarDay(searchParams.get("timeZone"));
    const now = dayOf(new Date());
    // The year's totals and the growth rate, three months against the three
    // before, don't depend on the months shown.
    const shownFrom = new Date(now.getFullYear(), now.getMonth() - months + 1, 1);
    const yearStart = new Date(now.getFullYear(), 0, 1);
    const growthFrom = new Date(now.getFullYear(), now.getMonth() - 5, 1);
    const recentFrom = new Date(now.getFullYear(), now.getMonth() - 2, 1);
    const startDate = new Date(
      Math.min(shownFrom.getTime(), yearStart.getTime(), growthFrom.getTime()),
    );

    // Fetch reports grouped by month
    // The demo job every new account is given is not work.
    const own = { ...(await ownRecords(target.userId)), isSample: false };
    const { read: reports, asOf } = await readAsOf(own, () => everyRow(filters.hazardType, (page, db) => db.report.findMany({
      where: {
        ...own,
        // Two days early: time zones can be 26 hours apart. A report from the
        // month before has no month below to land in.
        createdAt: { gte: new Date(startDate.getTime() - 48 * 60 * 60 * 1000) },
        ...filters.status,
      },
      ...page,
      select: {
        id: true,
        hazardType: true,
        createdAt: true,
        updatedAt: true,
        completionDate: true,
        lastEditedAt: true,
        status: true,
        totalCost: true,
        estimates: {
          take: 1,
          orderBy: { createdAt: "desc" },
          select: { totalIncGST: true },
        },
      },
    })));

    // Group by month
    const monthlyMap = new Map<string, MonthlyData>();

    // Initialize all months
    for (let i = 0; i < months; i++) {
      const date = new Date(
        now.getFullYear(),
        now.getMonth() - months + 1 + i,
        1,
      );
      const monthKey = `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, "0")}`;
      const monthLabel = date.toLocaleDateString("en-AU", {
        month: "short",
        year: "numeric",
      });

      monthlyMap.set(monthKey, {
        month: monthKey,
        monthLabel,
        reports: 0,
        revenue: 0,
        completed: 0,
        pending: 0,
      });
    }

    // Aggregate report data
    let ytdReports = 0;
    let ytdRevenue = 0;
    let recentTotal = 0;
    let previousTotal = 0;
    reports.forEach((report) => {
      const date = dayOf(report.createdAt);
      if (date >= recentFrom) recentTotal += 1;
      else if (date >= growthFrom) previousTotal += 1;
      if (date.getFullYear() === now.getFullYear()) {
        ytdReports += 1;
        ytdRevenue += reportRevenue(report);
      }
      const monthKey = `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, "0")}`;

      const data = monthlyMap.get(monthKey);
      if (data) {
        data.reports += 1;
        data.revenue += reportRevenue(report);

        if (reportCompletedAt(report)) {
          data.completed += 1;
        } else {
          data.pending += 1;
        }
      }
    });

    // Convert to array and sort
    const monthlyData = Array.from(monthlyMap.values())
      .map((month) => ({ ...month, revenue: cents(month.revenue) }))
      .sort((a, b) => a.month.localeCompare(b.month));

    // Calculate trends
    const totalReports = monthlyData.reduce((sum, m) => sum + m.reports, 0);
    const totalRevenue = cents(monthlyData.reduce((sum, m) => sum + m.revenue, 0));
    const avgMonthlyReports = totalReports / months;
    const avgMonthlyRevenue = totalRevenue / months;

    // Calculate growth (compare last 3 months to previous 3 months)
    const growthRate = shownPercent(recentTotal, previousTotal);

    // Find best and worst months
    const sortedByReports = [...monthlyData].sort(
      (a, b) => b.reports - a.reports,
    );
    const bestMonth = sortedByReports[0];
    const worstMonth = sortedByReports[sortedByReports.length - 1];

    return NextResponse.json(await moneySafe(session, {
      asOf,
      monthlyData,
      summary: {
        totalReports,
        totalRevenue,
        avgMonthlyReports: Math.round(avgMonthlyReports * 10) / 10,
        avgMonthlyRevenue: cents(avgMonthlyRevenue),
        growthRate,
        bestMonth: bestMonth
          ? {
              label: bestMonth.monthLabel,
              reports: bestMonth.reports,
            }
          : null,
        worstMonth: worstMonth
          ? {
              label: worstMonth.monthLabel,
              reports: worstMonth.reports,
            }
          : null,
        ytd: {
          reports: ytdReports,
          revenue: cents(ytdRevenue),
        },
      },
    }));
  } catch (error) {
    return fromException(request, error, { stage: "load" });
  }
}
