import { reportState } from "@/lib/report-state";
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
  cents,
  changeText,
  clientNamer,
  dayKey,
  daysInPeriod,
  hazardName,
  reportPeriod,
  reportRevenue,
  fullMoney,
  shortMoney,
  shownHours,
  reportCompletedAt,
  turnaroundHours,
  totalRevenue as revenueOf,
  type ReportPeriod,
} from "@/lib/analytics/report-period";
import { askedFilters, figuresFor, readAsOf } from "@/lib/analytics/report-query";

/**
 * The point of the chart a day belongs to: the day itself for up to a month, or
 * else its week of the month. Points are kept apart by their year, whatever the
 * label says. The label names the year once the period, by the reader's
 * calendar, touches more than one.
 */
function chartPoint(period: ReportPeriod, dayOf: (at: Date) => Date) {
  const byDay = calendarDaysIn(period, dayOf) <= 31;
  const oneYear = dayOf(period.start).getFullYear() === dayOf(period.end).getFullYear();
  return (day: Date): { key: string; label: string } => {
    if (byDay) {
      return { key: dayKey(day), label: day.toLocaleDateString("en-AU", { month: "short", day: "numeric" }) };
    }
    const week = Math.ceil(day.getDate() / 7);
    const label = `${day.toLocaleDateString("en-AU", { month: "short" })} Week ${week}`;
    return {
      key: `${day.getFullYear()}-${day.getMonth()}-${week}`,
      label: oneYear ? label : `${label} ${day.getFullYear()}`,
    };
  };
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
    const filters = askedFilters(searchParams);
    if (!period || !filters) {
      return apiError(request, {
        code: "VALIDATION",
        message: filters
          ? "Choose a listed date range, or a start date on or before the end date"
          : "Choose a listed status, and give each filter once, with a value",
        status: 400,
      });
    }
    const dayOf = calendarDay(searchParams.get("timeZone"));
    // The demo job every new account is given is not work.
    const own = { ...(await ownRecords(targetUserId)), isSample: false };
    const {
      read: { reports, previous: previousReports, version },
      asOf,
    } = await readAsOf(own, () => figuresFor(own, filters, period));
    reports.sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime());

    // Process reports data
    const reportsWithCost = reports.map((report) => ({
      ...report,
      cost: reportRevenue(report),
      state: reportState({ ...report, country: report.user?.organization?.country }),
    }));

    // Calculate KPIs
    const totalReports = reports.length;
    const totalRevenue = revenueOf(reports);
    const avgReportValue = totalReports > 0 ? totalRevenue / totalReports : 0;

    // Average turnaround (creation to completion) of the finished reports
    const turnaroundTimes = reportsWithCost
      .map(turnaroundHours)
      .filter((hours) => hours !== null);

    // One dated no later than it began is finished too, in no known time.
    const finished = reportsWithCost.filter(reportCompletedAt).length;
    // With none timed there is no average, which isn't an average of nothing.
    const averageOf = (hours: number[]) =>
      hours.length > 0 ? hours.reduce((sum, h) => sum + h, 0) / hours.length : null;
    const avgCompletionTime = averageOf(turnaroundTimes);

    // Report trends over time
    const trendMap = new Map<
      string,
      { label: string; reports: number; revenue: number; date: Date }
    >();
    const pointOf = chartPoint(period, dayOf);
    reportsWithCost.forEach((report) => {
      const { key, label } = pointOf(dayOf(report.createdAt));
      const existing = trendMap.get(key);
      if (existing) {
        trendMap.set(key, {
          label,
          reports: existing.reports + 1,
          revenue: existing.revenue + (report.cost || 0),
          date: existing.date, // keep earliest date for sorting
        });
      } else {
        trendMap.set(key, {
          label,
          reports: 1,
          revenue: report.cost || 0,
          date: report.createdAt,
        });
      }
    });

    // Sort trend data by original date
    const reportTrendData = Array.from(trendMap.values())
      .map((data) => ({
        date: data.label,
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
      average: { revenue: cents(totalRevenue / daysInPeriod(dateRange, period, dayOf)) },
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
      .sort((a, b) => b.value - a.value || (a.state < b.state ? -1 : 1));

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
        count: hours.length,
      }))
      .sort((a, b) => b.hours - a.hours);

    // Top clients by revenue. Who is listed, and in what order, gives away who
    // brings in more, so a reader who may not see prices gets them by reports.
    const mayPrice = await canSeeMoney(session);
    const clientRevenue = new Map<
      string,
      { name: string; revenue: number; reports: number }
    >();
    const clientOf = clientNamer([...reports, ...previousReports]);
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

    // To the cent before they are compared: what is left over from adding
    // decimals would decide which of two level clients comes first.
    const topClients = Array.from(clientRevenue.values())
      .map((client) => ({ name: client.name, reports: client.reports, revenue: cents(client.revenue) }))
      .sort(
        (a, b) =>
          (mayPrice ? b.revenue - a.revenue : 0) || b.reports - a.reports || (a.name < b.name ? -1 : 1),
      )
      .slice(0, 5);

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
    const prevTotalReports = previousReports.length;
    const prevTotalRevenue = revenueOf(previousReports);
    const prevAvgReportValue =
      prevTotalReports > 0 ? prevTotalRevenue / prevTotalReports : 0;

    const prevTurnaroundTimes = previousReports
      .map(turnaroundHours)
      .filter((hours) => hours !== null);

    const prevAvgCompletion = averageOf(prevTurnaroundTimes);

    const periodComparison = {
      current: { reports: totalReports, revenue: totalRevenue },
      previous: {
        reports: prevTotalReports,
        revenue: prevTotalRevenue,
      },
      changes: {
        reports: changeText(totalReports, prevTotalReports),
        revenue: changeText(totalRevenue, prevTotalRevenue),
      },
    };

    return NextResponse.json(await moneySafe(session, {
      kpis: {
        totalReports: {
          value: totalReports,
          change: changeText(totalReports, prevTotalReports),
        },
        totalRevenue: {
          value: totalRevenue,
          formatted: shortMoney(totalRevenue),
          change: changeText(totalRevenue, prevTotalRevenue),
        },
        avgReportValue: {
          value: cents(avgReportValue),
          formatted: fullMoney(avgReportValue),
          change: changeText(cents(avgReportValue), cents(prevAvgReportValue)),
        },
        avgCompletion: {
          value: avgCompletionTime,
          formatted: avgCompletionTime !== null
            ? `${shownHours(avgCompletionTime)} hrs`
            : finished > 0 ? "No time on record" : "None finished",
          change:
            avgCompletionTime === null || prevAvgCompletion === null
              ? "—"
              : changeText(avgCompletionTime, prevAvgCompletion),
          /** Why there is no change to show, when there isn't. */
          ...(avgCompletionTime === null
            ? { note: "No times in this period to compare" }
            : prevAvgCompletion === null && { note: "No times before to compare with" }),
          /** How many reports are finished, and how many of those the average is over. */
          finished,
          count: turnaroundTimes.length,
        },
      },
      // The export asks for exactly this period, and for these same figures.
      period: { from: period.start.toISOString(), to: period.end.toISOString() },
      ...(mayPrice && { version }),
      asOf,
      daily,
      reportTrendData,
      hazardDistribution,
      insuranceTypeData,
      // RA-8494: each state's value is revenue; a technician gets the counts, most first.
      statePerformance: mayPrice
        ? statePerformance
        : statePerformance
            .map(({ state, reports }) => ({ state, reports }))
            // States level on reports go by name: their order would say which brought in more.
            .sort((a, b) => b.reports - a.reports || (a.state < b.state ? -1 : 1)),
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
