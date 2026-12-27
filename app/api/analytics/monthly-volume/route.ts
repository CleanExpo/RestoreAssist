import { ownRecords } from "@/lib/auth/own-records";
import { NextRequest, NextResponse } from "next/server";
import { getServerSession } from "next-auth";
import { authOptions } from "@/lib/auth";
import { prisma } from "@/lib/prisma";
import { apiError, fromException } from "@/lib/api-errors";
import { moneySafe } from "@/lib/auth/redact-money";
import { calendarDay, reportCompletedAt, reportRevenue } from "@/lib/analytics/report-period";
import { analyticsTarget, everyRow, reportFilters } from "@/lib/analytics/report-query";

interface MonthlyData {
  month: string;
  monthLabel: string;
  reports: number;
  revenue: number;
  completed: number;
  pending: number;
}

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
    const months = Math.min(
      60,
      Math.max(1, parseInt(searchParams.get("months") || "12") || 12),
    );
    const target = await analyticsTarget(session.user.id, searchParams.get("userId"));
    if (!target.ok) return apiError(request, target);
    const filters = reportFilters({
      hazardType: searchParams.get("hazardType"),
      status: searchParams.get("status"),
    });
    if (!filters) {
      return apiError(request, {
        code: "VALIDATION",
        message: "Choose a listed status",
        status: 400,
      });
    }

    // Calculate date range
    const dayOf = calendarDay(searchParams.get("timeZone"));
    const now = dayOf(new Date());
    // Read from January at least: the year's totals don't depend on the months shown.
    const shownFrom = new Date(now.getFullYear(), now.getMonth() - months + 1, 1);
    const yearStart = new Date(now.getFullYear(), 0, 1);
    const startDate = shownFrom < yearStart ? shownFrom : yearStart;

    // Fetch reports grouped by month
    const own = await ownRecords(target.userId);
    const reports = await everyRow((page, db) => db.report.findMany({
      where: {
        ...own,
        // A day early, for time zones ahead of the server. A report from the
        // month before has no month below to land in.
        createdAt: { gte: new Date(startDate.getTime() - 24 * 60 * 60 * 1000) },
        ...filters,
      },
      ...page,
      select: {
        id: true,
        createdAt: true,
        updatedAt: true,
        completionDate: true,
        status: true,
        totalCost: true,
        estimates: {
          take: 1,
          orderBy: { createdAt: "desc" },
          select: { totalIncGST: true },
        },
      },
    }));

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
    reports.forEach((report) => {
      const date = dayOf(report.createdAt);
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
    const monthlyData = Array.from(monthlyMap.values()).sort((a, b) =>
      a.month.localeCompare(b.month),
    );

    // Calculate trends
    const totalReports = monthlyData.reduce((sum, m) => sum + m.reports, 0);
    const totalRevenue = monthlyData.reduce((sum, m) => sum + m.revenue, 0);
    const avgMonthlyReports = totalReports / months;
    const avgMonthlyRevenue = totalRevenue / months;

    // Calculate growth (compare last 3 months to previous 3 months)
    const recentMonths = monthlyData.slice(-3);
    const previousMonths = monthlyData.slice(-6, -3);

    const recentTotal = recentMonths.reduce((sum, m) => sum + m.reports, 0);
    const previousTotal = previousMonths.reduce((sum, m) => sum + m.reports, 0);

    // From nothing to something has no percentage: 100% stands for it, as on
    // the other cards.
    const growthRate =
      previousTotal > 0
        ? ((recentTotal - previousTotal) / previousTotal) * 100
        : recentTotal > 0
          ? 100
          : 0;

    // Find best and worst months
    const sortedByReports = [...monthlyData].sort(
      (a, b) => b.reports - a.reports,
    );
    const bestMonth = sortedByReports[0];
    const worstMonth = sortedByReports[sortedByReports.length - 1];

    return NextResponse.json(await moneySafe(session, {
      monthlyData,
      summary: {
        totalReports,
        totalRevenue,
        avgMonthlyReports: Math.round(avgMonthlyReports * 10) / 10,
        avgMonthlyRevenue: Math.round(avgMonthlyRevenue),
        growthRate: Math.round(growthRate * 10) / 10,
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
          revenue: ytdRevenue,
        },
      },
    }));
  } catch (error) {
    return fromException(request, error, { stage: "load" });
  }
}
