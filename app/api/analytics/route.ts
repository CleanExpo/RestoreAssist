import { ownRecords } from "@/lib/auth/own-records";
import { NextRequest, NextResponse } from "next/server";
import { getServerSession } from "next-auth";
import { authOptions } from "@/lib/auth";
import { prisma } from "@/lib/prisma";
import { apiError, fromException } from "@/lib/api-errors";
import { canSeeMoney, moneySafe } from "@/lib/auth/redact-money";
import {
  calendarDay,
  calendarDaysIn,
  changePercent,
  clientNamer,
  dayKey,
  daysInPeriod,
  hazardName,
  reportPeriod,
  reportRevenue,
  reportState,
  turnaroundHours,
  type ReportPeriod,
} from "@/lib/analytics/report-period";
import { everyRow, figuresVersion, statusFilter } from "@/lib/analytics/report-query";

/** To the cent. Parts rounded to the dollar would not add up to the total shown. */
const cents = (amount: number) => Math.round(amount * 100) / 100;

// Helper function to format date for grouping
// By day for up to a month, then by week. The year is named once a period
// spans more than one, so the same week of two years never shares a point.
function formatDateForGrouping(date: Date, { start, end }: ReportPeriod): string {
  const days = (end.getTime() - start.getTime()) / (24 * 60 * 60 * 1000);
  if (days <= 31) {
    return date.toLocaleDateString("en-AU", { month: "short", day: "numeric" });
  }
  const year = start.getFullYear() === end.getFullYear() ? "" : ` ${date.getFullYear()}`;
  return `${date.toLocaleDateString("en-AU", { month: "short" })} Week ${Math.ceil(date.getDate() / 7)}${year}`;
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
    const dateRange = searchParams.get("dateRange") || "30days";
    const userIdParam = searchParams.get("userId");

    // If userId is provided, validate that the user belongs to the same organization
    let targetUserId = session.user.id;
    if (userIdParam && userIdParam !== session.user.id) {
      // Re-validate the caller's role from the DB, not the JWT claim (CLAUDE.md
      // rule 1: the session role is stale). A demoted admin/manager must lose
      // cross-user access immediately, not at JWT expiry.
      const currentUser = await prisma.user.findUnique({
        where: { id: session.user.id },
        select: { organizationId: true, role: true },
      });

      const isAdmin = currentUser?.role === "ADMIN";
      const isManager = currentUser?.role === "MANAGER";

      // Only Admins and Managers can view other users' analytics
      if (!isAdmin && !isManager) {
        return apiError(request, {
          code: "FORBIDDEN",
          message:
            "Only Admins and Managers can view other team members' analytics",
          status: 403,
        });
      }

      // Verify the target user is in the same organization
      if (!currentUser?.organizationId) {
        return apiError(request, {
          code: "VALIDATION",
          message: "You are not part of an organization",
          status: 400,
        });
      }

      const targetUser = await prisma.user.findUnique({
        where: { id: userIdParam },
        select: {
          id: true,
          organizationId: true,
          role: true,
          managedById: true,
        },
      });

      if (!targetUser) {
        return apiError(request, {
          code: "NOT_FOUND",
          message: "User not found",
          status: 404,
        });
      }

      if (targetUser.organizationId !== currentUser.organizationId) {
        return apiError(request, {
          code: "FORBIDDEN",
          message: "User is not in your organization",
          status: 403,
        });
      }

      // Admin: Can view Managers and Technicians (not other Admins)
      if (isAdmin) {
        if (targetUser.role === "ADMIN" && targetUser.id !== session.user.id) {
          return apiError(request, {
            code: "FORBIDDEN",
            message: "Cannot view other Admin accounts",
            status: 403,
          });
        }
      }

      // Manager: Can only view Technicians (all Technicians in the organization)
      if (isManager) {
        if (targetUser.role !== "USER") {
          return apiError(request, {
            code: "FORBIDDEN",
            message: "Managers can only view Technicians' analytics",
            status: 403,
          });
        }
        // Managers can view any Technician in their organization (not just the ones they manage)
        // This allows them to see analytics for all Technicians, similar to how Admins see all team members
      }

      targetUserId = userIdParam;
    }

    const period = reportPeriod({
      dateRange,
      from: searchParams.get("from"),
      to: searchParams.get("to"),
      timeZone: searchParams.get("timeZone"),
    });
    const hazardType = searchParams.get("hazardType");
    const filters = statusFilter(searchParams.get("status"));
    if (!period || !filters) {
      return apiError(request, {
        code: "VALIDATION",
        message: filters
          ? "Choose a listed date range, or a start date on or before the end date"
          : "Choose a listed status",
        status: 400,
      });
    }
    const dayOf = calendarDay(searchParams.get("timeZone"));
    const own = await ownRecords(targetUserId);
    const where = {
      ...own,
      createdAt: { gte: period.start, lte: period.end },
      ...filters,
    };

    // RA-1322 — switch to an explicit select so we transfer ~500 bytes
    // per row instead of ~20 KB. The default `include` path pulled every
    // column including @db.Text bodies (technicianFieldReport, moisture
    // readings JSON, etc.) — 5000 rows × 20 KB = 100 MB resident per
    // request, and this runs twice (current + previous period) for a
    // 200 MB footprint. Vercel fn default is 1 GB.
    // Only the fields actually consumed downstream are selected.
    const reports = await everyRow(hazardType, (page, db) => db.report.findMany({
      where,
      ...page,
      select: {
        id: true,
        createdAt: true,
        updatedAt: true,
        completionDate: true,
        totalCost: true,
        propertyAddress: true,
        propertyPostcode: true,
        user: { select: { organization: { select: { country: true } } } },
        hazardType: true,
        insuranceType: true,
        clientId: true,
        clientName: true,
        status: true,
        estimates: {
          take: 1,
          orderBy: { createdAt: "desc" },
          select: { totalIncGST: true },
        },
        client: {
          select: { name: true, company: true },
        },
      },
    }));
    reports.sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime());

    // Process reports data
    const reportsWithCost = reports.map((report) => ({
      ...report,
      cost: reportRevenue(report),
      state: reportState({ ...report, country: report.user?.organization?.country }),
    }));

    // Calculate KPIs
    const totalReports = reports.length;
    const totalRevenue = reportsWithCost.reduce(
      (sum, r) => sum + (r.cost || 0),
      0,
    );
    const avgReportValue = totalReports > 0 ? totalRevenue / totalReports : 0;

    // Average turnaround (creation to completion) of the finished reports
    const turnaroundTimes = reportsWithCost
      .map(turnaroundHours)
      .filter((hours) => hours !== null);

    const avgCompletionTime =
      turnaroundTimes.length > 0
        ? turnaroundTimes.reduce((sum, h) => sum + h, 0) /
          turnaroundTimes.length
        : 0;

    // Report trends over time
    const trendMap = new Map<
      string,
      { reports: number; revenue: number; date: Date }
    >();
    reportsWithCost.forEach((report) => {
      const dateKey = formatDateForGrouping(dayOf(report.createdAt), period);
      const existing = trendMap.get(dateKey);
      if (existing) {
        trendMap.set(dateKey, {
          reports: existing.reports + 1,
          revenue: existing.revenue + (report.cost || 0),
          date: existing.date, // keep earliest date for sorting
        });
      } else {
        trendMap.set(dateKey, {
          reports: 1,
          revenue: report.cost || 0,
          date: report.createdAt,
        });
      }
    });

    // Sort trend data by original date
    const reportTrendData = Array.from(trendMap.entries())
      .map(([dateKey, data]) => ({
        date: dateKey,
        reports: data.reports,
        revenue: cents(data.revenue),
        sortDate: data.date,
      }))
      .sort((a, b) => a.sortDate.getTime() - b.sortDate.getTime())
      .map(({ sortDate: _sortDate, ...rest }) => rest);

    // By calendar day, whatever the chart groups by. Every day of the period
    // counts towards the average, with or without a report.
    const revenueByDay = new Map<string, number>();
    reportsWithCost.forEach((report) => {
      const day = dayKey(dayOf(report.createdAt));
      revenueByDay.set(day, (revenueByDay.get(day) ?? 0) + report.cost);
    });
    // A day with no report took nothing. If every day had one, the highest may
    // still be below zero.
    const everyDayHasOne = revenueByDay.size >= calendarDaysIn(period, dayOf);
    const highestDay = [...revenueByDay.values()].reduce(
      (highest, revenue) => Math.max(highest, revenue),
      everyDayHasOne ? -Infinity : 0,
    );
    const daily = {
      average: { revenue: Math.round(totalRevenue / daysInPeriod(dateRange, period, dayOf)) },
      highest: { revenue: cents(highestDay) },
    };

    // Hazard distribution
    const hazardCounts = new Map<string, number>();
    reportsWithCost.forEach((report) => {
      const hazard = hazardName(report.hazardType);
      hazardCounts.set(hazard, (hazardCounts.get(hazard) || 0) + 1);
    });

    const hazardColors: { [key: string]: string } = {
      Water: "#3b82f6",
      Fire: "#f97316",
      Storm: "#8b5cf6",
      Mould: "#10b981",
      Other: "#6b7280",
    };

    const hazardDistribution = Array.from(hazardCounts.entries())
      .map(([name, value]) => ({
        name,
        value,
        color: hazardColors[name] || "#6b7280",
      }))
      .sort((a, b) => b.value - a.value);

    // Insurance type distribution
    const insuranceCounts = new Map<string, number>();
    reportsWithCost.forEach((report) => {
      const type = report.insuranceType || "Other";
      insuranceCounts.set(type, (insuranceCounts.get(type) || 0) + 1);
    });

    const insuranceTypeData = Array.from(insuranceCounts.entries())
      .map(([type, count]) => ({
        type,
        count,
      }))
      .sort((a, b) => b.count - a.count);

    // State performance
    const byState = new Map<string, { reports: number; revenue: number }>();
    reportsWithCost.forEach((report) => {
      if (report.state) {
        const existing = byState.get(report.state) ?? { reports: 0, revenue: 0 };
        byState.set(report.state, {
          reports: existing.reports + 1,
          revenue: existing.revenue + report.cost,
        });
      }
    });

    const statePerformance = Array.from(byState.entries())
      .map(([state, { reports, revenue }]) => ({ state, reports, value: cents(revenue) }))
      .sort((a, b) => b.value - a.value);

    // Turnaround time by hazard type
    const hazardTurnaround = new Map<string, number[]>();
    reportsWithCost.forEach((report) => {
      const hazard = hazardName(report.hazardType);
      const hours = turnaroundHours(report);
      if (hours !== null) {
        const existing = hazardTurnaround.get(hazard) || [];
        existing.push(hours);
        hazardTurnaround.set(hazard, existing);
      }
    });

    const turnaroundTime = Array.from(hazardTurnaround.entries())
      .map(([hazard, hours]) => ({
        hazard,
        hours: hours.reduce((sum, h) => sum + h, 0) / hours.length,
      }))
      .sort((a, b) => b.hours - a.hours);

    // Top clients by revenue
    const clientRevenue = new Map<
      string,
      { name: string; revenue: number; reports: number }
    >();
    const clientOf = clientNamer(reports);
    reportsWithCost.forEach((report) => {
      const clientName = clientOf(report);
      const existing = clientRevenue.get(clientName) || {
        name: clientName,
        revenue: 0,
        reports: 0,
      };
      clientRevenue.set(clientName, {
        name: clientName,
        revenue: existing.revenue + (report.cost || 0),
        reports: existing.reports + 1,
      });
    });

    const topClients = Array.from(clientRevenue.values())
      .sort((a, b) => b.revenue - a.revenue)
      .slice(0, 5)
      .map((client) => ({
        name: client.name,
        reports: client.reports,
        revenue: cents(client.revenue),
      }));

    // Status distribution (report pipeline)
    const statusOrder = [
      "DRAFT",
      "PENDING",
      "APPROVED",
      "COMPLETED",
      "ARCHIVED",
    ] as const;
    const statusCounts = new Map<string, { count: number; revenue: number }>();
    statusOrder.forEach((s) => statusCounts.set(s, { count: 0, revenue: 0 }));
    reportsWithCost.forEach((report) => {
      const status = report.status || "DRAFT";
      const existing = statusCounts.get(status) || { count: 0, revenue: 0 };
      statusCounts.set(status, {
        count: existing.count + 1,
        revenue: existing.revenue + (report.cost || 0),
      });
    });
    const statusDistribution = statusOrder
      .map((status) => {
        const data = statusCounts.get(status)!;
        return { status, count: data.count, revenue: cents(data.revenue) };
      })
      .filter((d) => d.count > 0);

    // Activity by day of week (0 = Sunday, 1 = Monday, ...)
    const dayNames = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
    const byDayMap = new Map<number, { reports: number; revenue: number }>();
    for (let i = 0; i < 7; i++) byDayMap.set(i, { reports: 0, revenue: 0 });
    reportsWithCost.forEach((report) => {
      const day = dayOf(report.createdAt).getDay();
      const existing = byDayMap.get(day)!;
      byDayMap.set(day, {
        reports: existing.reports + 1,
        revenue: existing.revenue + (report.cost || 0),
      });
    });
    const byDayOfWeek = dayNames.map((day, i) => {
      const data = byDayMap.get(i)!;
      return {
        day,
        dayNumber: i,
        reports: data.reports,
        revenue: cents(data.revenue),
      };
    });

    // Calculate change percentages (compared to previous period)
    // Previous period is the same duration but before the current period.
    const previousPeriodFilter = {
      ...where,
      createdAt: { gte: period.previousStart, lt: period.start },
    };

    // RA-1322 — same explicit-select treatment as the primary query.
    // Previous-period aggregation only uses dates + first-estimate value.
    const previousReports = await everyRow(hazardType, (page, db) => db.report.findMany({
      where: previousPeriodFilter,
      ...page,
      select: {
        id: true,
        status: true,
        hazardType: true,
        createdAt: true,
        updatedAt: true,
        completionDate: true,
        totalCost: true,
        estimates: {
          take: 1,
          orderBy: { createdAt: "desc" },
          select: { totalIncGST: true },
        },
      },
    }));

    const prevTotalReports = previousReports.length;
    const prevTotalRevenue = previousReports.reduce(
      (sum, r) => sum + reportRevenue(r),
      0,
    );
    const prevAvgReportValue =
      prevTotalReports > 0 ? prevTotalRevenue / prevTotalReports : 0;

    const prevTurnaroundTimes = previousReports
      .map(turnaroundHours)
      .filter((hours) => hours !== null);

    const prevAvgCompletion =
      prevTurnaroundTimes.length > 0
        ? prevTurnaroundTimes.reduce((sum, h) => sum + h, 0) /
          prevTurnaroundTimes.length
        : 0;

    const calculateChange = (current: number, previous: number) => {
      const rounded = Math.round(changePercent(current, previous));
      return `${rounded > 0 ? "+" : ""}${rounded || 0}%`;
    };

    const periodComparison = {
      current: { reports: totalReports, revenue: Math.round(totalRevenue) },
      previous: {
        reports: prevTotalReports,
        revenue: Math.round(prevTotalRevenue),
      },
      changes: {
        reports: calculateChange(totalReports, prevTotalReports),
        revenue: calculateChange(totalRevenue, prevTotalRevenue),
      },
    };

    const mayPrice = await canSeeMoney(session);
    return NextResponse.json(await moneySafe(session, {
      kpis: {
        totalReports: {
          value: totalReports,
          change: calculateChange(totalReports, prevTotalReports),
        },
        totalRevenue: {
          value: Math.round(totalRevenue),
          formatted: `$${(totalRevenue / 1000).toFixed(2)}K`,
          change: calculateChange(totalRevenue, prevTotalRevenue),
        },
        avgReportValue: {
          value: Math.round(avgReportValue),
          formatted: `$${Math.round(avgReportValue).toLocaleString()}`,
          change: calculateChange(avgReportValue, prevAvgReportValue),
        },
        avgCompletion: {
          value: avgCompletionTime.toFixed(1),
          formatted: `${avgCompletionTime.toFixed(1)} hrs`,
          change: calculateChange(avgCompletionTime, prevAvgCompletion),
        },
      },
      // The export asks for exactly this period, and for these same figures.
      period: { from: period.start.toISOString(), to: period.end.toISOString() },
      ...(mayPrice && { version: figuresVersion(reports) }),
      daily,
      reportTrendData,
      hazardDistribution,
      insuranceTypeData,
      // RA-8494: each state's value is revenue; a technician gets the counts, most first.
      statePerformance: mayPrice
        ? statePerformance
        : statePerformance
            .map(({ state, reports }) => ({ state, reports }))
            .sort((a, b) => b.reports - a.reports),
      turnaroundTime,
      topClients,
      statusDistribution,
      byDayOfWeek,
      periodComparison,
    }));
  } catch (error) {
    return fromException(request, error, { stage: "load" });
  }
}
