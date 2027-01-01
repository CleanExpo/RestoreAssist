import { NextRequest, NextResponse } from "next/server";
import { getServerSession } from "next-auth";
import { authOptions } from "@/lib/auth";
import { apiError, fromException } from "@/lib/api-errors";
import { linearRegression } from "@/lib/analytics-utils";
import { assertMoneyViewer } from "@/lib/auth/redact-money";
import { calendarDay, cents, dayKey, reportRevenue } from "@/lib/analytics/report-period";
import { everyRow, askedFilters, askedNow, askedNumber, readAsOf, TargetRefused, targetReports } from "@/lib/analytics/report-query";

/**
 * GET /api/analytics/revenue-projections
 * The forecast has a window of its own: it learns from the last 90 days and
 * runs for `days` from tomorrow. A person, hazard and status narrow it; a date
 * range is not read, and the page sends none.
 */

/** The calendar day a number of days after `day`. */
const daysAfter = (day: Date, days: number) =>
  new Date(day.getFullYear(), day.getMonth(), day.getDate() + days);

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

    const { searchParams } = new URL(request.url);
    const days = askedNumber(searchParams, "days", { otherwise: 30, most: 365 });
    if (days === null) {
      return apiError(request, {
        code: "VALIDATION",
        message: "days must be a whole number above 0",
        status: 400,
      });
    }

    // The forecast always learns from the last 90 days where the reader is, today
    // included. Read two days more: the server's midnight is not the reader's.
    const dayOf = calendarDay(searchParams.get("timeZone"));
    const now = askedNow(searchParams);
    if (!now) {
      return apiError(request, { code: "VALIDATION", message: "now must be an exact moment", status: 400 });
    }
    const today = dayOf(now);
    const firstDay = dayKey(daysAfter(today, -89));
    const filters = askedFilters(searchParams, ["days", "now"]);
    if (!filters) {
      return apiError(request, {
        code: "VALIDATION",
        message: "Choose a listed status, and give each filter once, with a value",
        status: 400,
      });
    }
    const own = targetReports(session.user.id, searchParams.get("userId"));
    const { read, asOf } = await readAsOf(own, () => everyRow(own, filters.hazardType, (page, db, where) => db.report.findMany({
      where: {
        ...where,
        createdAt: { gte: daysAfter(today, -91), lte: now },
        ...filters.status,
      },
      ...page,
      select: {
        id: true,
        createdAt: true,
        hazardType: true,
        totalCost: true,
        estimates: {
          take: 1,
          orderBy: { createdAt: "desc" },
          select: { totalIncGST: true },
        },
      },
    })));

    const reports = read.filter((report) => dayKey(dayOf(report.createdAt)) >= firstDay);

    const dailyRevenue = new Map<string, number>();
    reports.forEach((report) => {
      const key = dayKey(dayOf(report.createdAt));
      dailyRevenue.set(key, (dailyRevenue.get(key) || 0) + reportRevenue(report));
    });

    // One point for every one of the 90 days. A day without a report earned
    // nothing: leaving it out would forecast a report every day.
    const historical: Array<{ date: string; revenue: number; isProjected: boolean }> = [];
    if (reports.length > 0) {
      for (let day = daysAfter(today, -89); day <= today; day = daysAfter(day, 1)) {
        const date = dayKey(day);
        historical.push({ date, revenue: dailyRevenue.get(date) || 0, isProjected: false });
      }
    }

    const regression = linearRegression(
      historical.map((day, index) => ({ x: index, y: day.revenue })),
    );
    // The forecast starts tomorrow, whenever the last report was.
    const forecast = (daysAhead: number) =>
      Math.max(0, regression.slope * (historical.length - 1 + daysAhead) + regression.intercept);
    // Added up before rounding: ninety days rounded one by one can be $45 out.
    const forecastTotal = (length: number) =>
      Math.round(Array.from({ length }, (_, i) => forecast(i + 1)).reduce((sum, value) => sum + value, 0));
    // Adding decimals leaves a slope of almost nothing on revenue that never
    // moved. Less than half a cent over the whole time is no trend.
    const moved = regression.slope * Math.max(0, historical.length - 1);
    const slope = Math.abs(moved) < 0.005 ? 0 : regression.slope;

    const projected = Array.from({ length: days }, (_, i) => ({
      date: dayKey(daysAfter(today, i + 1)),
      revenue: cents(forecast(i + 1)),
      isProjected: true,
    }));

    return NextResponse.json({
      asOf,
      historical,
      /** How many of the 90 days had a report: the rest are filled in as $0. */
      observedDays: dailyRevenue.size,
      projected,
      slope,
      intercept: regression.intercept,
      r_squared: regression.rSquared,
      projectedTotals: {
        days30: forecastTotal(30),
        days60: forecastTotal(60),
        days90: forecastTotal(90),
      },
      trend:
        slope > 0
          ? "improving"
          : slope < 0
            ? "declining"
            : "stable",
    });
  } catch (error) {
    if (error instanceof TargetRefused) return apiError(request, error.target);
    return fromException(request, error, { stage: "load" });
  }
}
