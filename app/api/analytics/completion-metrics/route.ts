import { ownRecords } from "@/lib/auth/own-records";
import { NextRequest, NextResponse } from "next/server";
import { getServerSession } from "next-auth";
import { authOptions } from "@/lib/auth";
import { prisma } from "@/lib/prisma";
import { apiError, fromException } from "@/lib/api-errors";
import {
  calendarDay,
  dayKey,
  hazardName,
  reportCompletedAt,
  reportPeriod,
  turnaroundHours,
} from "@/lib/analytics/report-period";
import { everyRow, askedFilters, readAsOf } from "@/lib/analytics/report-query";
import { average, median, calculatePercentiles } from "@/lib/analytics-utils";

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
    const dateRange = searchParams.get("dateRange") || "90days";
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

      if (
        !targetUser ||
        targetUser.organizationId !== currentUser.organizationId
      ) {
        return apiError(request, {
          code: "FORBIDDEN",
          message: "User not found or not in your organization",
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

    // Fetch all reports (for completion rate calculation)
    // The demo job every new account is given is not work.
    const own = { ...(await ownRecords(targetUserId)), isSample: false };
    const { read: allReports, asOf } = await readAsOf(own, () => everyRow(filters.hazardType, (page, db) => db.report.findMany({
      where: {
        ...own,
        createdAt: { gte: period.start, lte: period.end },
        ...filters.status,
      },
      ...page,
      select: {
        id: true,
        status: true,
        createdAt: true,
        completionDate: true,
        lastEditedAt: true,
        hazardType: true,
      },
    })));

    // Filter completed reports for time calculations
    const reports = allReports.filter(reportCompletedAt).map((r) => {
      const hours = turnaroundHours(r);
      return { ...r, days: hours === null ? null : hours / 24 };
    });

    // Calculate completion rate
    const totalReports = allReports.length;
    const completedReports = reports.length;
    const completionRate =
      totalReports > 0
        ? Math.round((completedReports / totalReports) * 100)
        : 0;

    // Handle empty data case
    if (reports.length === 0) {
      return NextResponse.json({
        asOf,
        overall: {
          avgDays: null,
          medianDays: null,
          p95Days: null,
          totalReports,
          completedReports: 0,
          completionRate: 0,
        },
        byHazardType: [],
        timeSeries: [],
        trend: "stable",
      });
    }

    // Calculate completion times (in days)
    const completionTimes: number[] = [];
    const timeSeriesData = new Map<string, number[]>();

    reports.forEach((report) => {
      const { days } = report;
      if (days !== null) {
        completionTimes.push(days);

        // Group by week
        const weekStart = dayOf(report.createdAt);
        weekStart.setDate(weekStart.getDate() - weekStart.getDay());
        const weekKey = dayKey(weekStart);

        const weekData = timeSeriesData.get(weekKey) || [];
        weekData.push(days);
        timeSeriesData.set(weekKey, weekData);
      }
    });

    // Calculate overall metrics
    const avgDays = average(completionTimes);
    const medianDays = median(completionTimes);
    const percentiles = calculatePercentiles(completionTimes, [95]);
    const p95Days = percentiles[95] || 0;
    // Not rounded: an hour is a part of a day, and rounds to none of one.
    const shown = (days: number) => (completionTimes.length > 0 ? days : null);

    // Group by hazard type
    const hazardMetrics = new Map<
      string,
      {
        hazardType: string;
        avgDays: number;
        count: number;
      }
    >();

    reports.forEach((report) => {
      const { days } = report;
      if (days !== null) {
        const hazard = hazardName(report.hazardType);
        const existing = hazardMetrics.get(hazard) || {
          hazardType: hazard,
          avgDays: 0,
          count: 0,
        };

        hazardMetrics.set(hazard, {
          hazardType: hazard,
          avgDays:
            (existing.avgDays * existing.count + days) / (existing.count + 1),
          count: existing.count + 1,
        });
      }
    });

    const byHazardType = Array.from(hazardMetrics.values()).sort(
      (a, b) => b.avgDays - a.avgDays,
    );

    // Time series data
    const timeSeries = Array.from(timeSeriesData.entries())
      .map(([date, times]) => ({
        date,
        avgCompletionDays: average(times),
      }))
      .sort((a, b) => new Date(a.date).getTime() - new Date(b.date).getTime());

    // Determine trend
    let trend: "improving" | "stable" | "declining" = "stable";
    if (timeSeries.length >= 2) {
      const firstHalf = timeSeries.slice(0, Math.floor(timeSeries.length / 2));
      const secondHalf = timeSeries.slice(Math.floor(timeSeries.length / 2));

      const firstAvg =
        firstHalf.reduce((sum, x) => sum + x.avgCompletionDays, 0) /
        firstHalf.length;
      const secondAvg =
        secondHalf.reduce((sum, x) => sum + x.avgCompletionDays, 0) /
        secondHalf.length;

      const change = ((firstAvg - secondAvg) / firstAvg) * 100;

      if (change > 5) trend = "improving";
      else if (change < -5) trend = "declining";
    }

    return NextResponse.json({
      asOf,
      overall: {
        // Reports dated before they began are finished, but took no known time.
        avgDays: shown(avgDays),
        medianDays: shown(medianDays),
        p95Days: shown(p95Days),
        totalReports: totalReports,
        completedReports: completedReports,
        completionRate: completionRate,
      },
      byHazardType,
      timeSeries,
      trend,
    });
  } catch (error) {
    return fromException(request, error, { stage: "load" });
  }
}
