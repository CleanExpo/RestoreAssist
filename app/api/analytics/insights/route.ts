import { ownRecords } from "@/lib/auth/own-records";
import { NextRequest, NextResponse } from "next/server";
import { getServerSession } from "next-auth";
import { authOptions } from "@/lib/auth";
import { prisma } from "@/lib/prisma";
import { apiError, fromException } from "@/lib/api-errors";
import { canSeeMoney, moneySafe } from "@/lib/auth/redact-money";
import {
  cents,
  changePercent,
  changeText,
  shownPercent,
  clientNamer,
  hazardName,
  leaders,
  listed,
  reportPeriod,
  reportRevenue,
  shortMoney,
  shownHours,
  totalRevenue,
  turnaroundHours,
} from "@/lib/analytics/report-period";
import { everyRow, askedFilters, readAsOf } from "@/lib/analytics/report-query";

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
        select: { id: true, organizationId: true, role: true },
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
      if (
        isAdmin &&
        targetUser.role === "ADMIN" &&
        targetUser.id !== session.user.id
      ) {
        return apiError(request, {
          code: "FORBIDDEN",
          message: "Cannot view other Admin accounts",
          status: 403,
        });
      }
      if (isManager && targetUser.role !== "USER") {
        return apiError(request, {
          code: "FORBIDDEN",
          message: "Managers can only view Technicians' analytics",
          status: 403,
        });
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

    // Explicit select (not include) so we don't pull the ~40 @db.Text Report
    // columns we never read — only the 7 scalars used below + 2 relations.
    const baseSelect = {
      id: true,
      createdAt: true,
      updatedAt: true,
      completionDate: true,
      lastEditedAt: true,
      status: true,
      hazardType: true,
      totalCost: true,
      clientId: true,
      clientName: true,
      estimates: {
        take: 1,
        orderBy: { createdAt: "desc" as const },
        select: { totalIncGST: true },
      },
      client: { select: { name: true, company: true } },
    };

    // The demo job every new account is given is not work.
    const own = { ...(await ownRecords(targetUserId)), isSample: false };
    const reportsBetween = (createdAt: { gte: Date; lte?: Date; lt?: Date }) =>
      everyRow(filters.hazardType, (page, db) =>
        db.report.findMany({
          where: { ...own, createdAt, ...filters.status },
          ...page,
          select: baseSelect,
        }),
      );
    const {
      read: [currentReports, previousReports],
      asOf,
    } = await readAsOf(own, () =>
      Promise.all([
        reportsBetween({ gte: period.start, lte: period.end }),
        reportsBetween({ gte: period.previousStart, lt: period.start }),
      ]),
    );

    const currentWithCost = currentReports.map((r) => ({
      ...r,
      revenue: reportRevenue(r),
    }));
    const previousWithCost = previousReports.map((r) => ({
      ...r,
      revenue: reportRevenue(r),
    }));

    const totalCurrentRevenue = totalRevenue(currentReports);
    const totalPrevRevenue = totalRevenue(previousReports);
    const revenueChangePct = changePercent(totalCurrentRevenue, totalPrevRevenue);
    const reportChange = changePercent(currentReports.length, previousReports.length);

    // Top hazard by count (current period)
    const hazardCounts = new Map<string, number>();
    currentWithCost.forEach((r) => {
      const h = hazardName(r.hazardType);
      hazardCounts.set(h, (hazardCounts.get(h) || 0) + 1);
    });
    const { names: topHazards, count: topHazardCount } = leaders(
      Array.from(hazardCounts, ([name, value]) => ({ name, value })),
    );

    // Completion times (current period, completed only)
    const completionHoursByHazard = new Map<string, number[]>();
    currentWithCost.forEach((r) => {
      const hours = turnaroundHours(r);
      if (hours === null) return;
      const hazard = hazardName(r.hazardType);
      const arr = completionHoursByHazard.get(hazard) || [];
      arr.push(hours);
      completionHoursByHazard.set(hazard, arr);
    });
    const hazardAvgHours = Array.from(completionHoursByHazard.entries()).map(
      ([hazard, hours]) => ({
        hazard,
        avgHours: hours.reduce((a, b) => a + b, 0) / hours.length,
        count: hours.length,
      }),
    );
    // Each says how many jobs it is from: one job says little about its hazard,
    // but leaving it out could call a faster one the slowest.
    const slowestHazards = [...hazardAvgHours]
      .sort((a, b) => b.avgHours - a.avgHours)
      .slice(0, 5);
    const fastestHazards = [...hazardAvgHours]
      .sort((a, b) => a.avgHours - b.avgHours)
      .slice(0, 5);

    // Top growing clients (current vs previous revenue)
    const clientOf = clientNamer([...currentReports, ...previousReports]);
    const currentByClient = new Map<
      string,
      { name: string; revenue: number; reports: number }
    >();
    currentWithCost.forEach((r) => {
      const name = clientOf(r);
      const cur = currentByClient.get(name) || { name, revenue: 0, reports: 0 };
      currentByClient.set(name, {
        name,
        revenue: cur.revenue + r.revenue,
        reports: cur.reports + 1,
      });
    });
    const previousByClient = new Map<
      string,
      { revenue: number; reports: number }
    >();
    previousWithCost.forEach((r) => {
      const name = clientOf(r);
      const cur = previousByClient.get(name) || { revenue: 0, reports: 0 };
      previousByClient.set(name, {
        revenue: cur.revenue + r.revenue,
        reports: cur.reports + 1,
      });
    });
    // Every client of either period: one whose credit is over has grown too. Who
    // is listed gives away whose revenue rose, so a reader who may not see
    // prices gets growth in reports. The card does the rounding.
    const mayPrice = await canSeeMoney(session);
    const growth = (c: { revenueChangePct: number; reportChangePct: number }) =>
      mayPrice ? c.revenueChangePct : c.reportChangePct;
    const topGrowingClients = [...new Set([...currentByClient.keys(), ...previousByClient.keys()])]
      .map((name) => {
        const cur = currentByClient.get(name) || { revenue: 0, reports: 0 };
        const prev = previousByClient.get(name) || { revenue: 0, reports: 0 };
        return {
          name,
          currentRevenue: cents(cur.revenue),
          currentReports: cur.reports,
          revenueChangePct: changePercent(cur.revenue, prev.revenue),
          reportChangePct: changePercent(cur.reports, prev.reports),
          // From nothing there is no percentage to give.
          isNew: (mayPrice ? cents(prev.revenue) : prev.reports) === 0,
        };
      })
      .filter((c) => growth(c) > 0)
      .sort((a, b) => growth(b) - growth(a) || (a.name < b.name ? -1 : 1))
      .slice(0, 5);

    // Executive summary (2-3 sentences)
    const revenueTrend =
      revenueChangePct > 5 ? "up" : revenueChangePct < -5 ? "down" : "stable";
    const revenueMoved = changeText(totalCurrentRevenue, totalPrevRevenue).replace(/^[+-]/, "");
    const reportsNow = `${currentReports.length} report${currentReports.length === 1 ? "" : "s"}`;
    const revenueChange = changeText(totalCurrentRevenue, totalPrevRevenue);
    const steadiness =
      revenueChange === "0%" ? "the same as the period before" : `within 5% of the period before (${revenueChange})`;
    const revenueSentence =
      cents(totalPrevRevenue) === 0 && cents(totalCurrentRevenue) !== 0
        ? `Revenue is ${shortMoney(totalCurrentRevenue)} across ${reportsNow}, with none in the period before.`
        : revenueTrend === "up"
        ? `Revenue is up ${revenueMoved} with ${reportsNow} this period.`
        : revenueTrend === "down"
          ? `Revenue is down ${revenueMoved} with ${reportsNow}.`
          : `Revenue is stable at ${shortMoney(totalCurrentRevenue)} across ${reportsNow}, ${steadiness}.`;
    const hazardReports = `${topHazardCount} report${topHazardCount !== 1 ? "s" : ""}`;
    const hazardSentence =
      topHazards.length > 1
        ? `${listed(topHazards)} lead with ${hazardReports} each.`
        : topHazards.length === 1
          ? `${topHazards[0]} leads with ${hazardReports}.`
          : "";
    const turnaroundSentence =
      slowestHazards.length > 0
        ? `Slowest turnaround: ${slowestHazards[0].hazard} (avg ${shownHours(slowestHazards[0].avgHours)}h, ${slowestHazards[0].count} job${slowestHazards[0].count === 1 ? "" : "s"}).`
        : "";

    // RA-8494: the revenue sentence is money; a technician's summary leaves it out.
    const summary = [mayPrice ? revenueSentence : "", hazardSentence, turnaroundSentence]
      .filter(Boolean)
      .join(" ");

    return NextResponse.json(await moneySafe(session, {
      asOf,
      summary,
      periodComparison: {
        currentReports: currentReports.length,
        previousReports: previousReports.length,
        currentRevenue: totalCurrentRevenue,
        previousRevenue: totalPrevRevenue,
        revenueChangePct: shownPercent(totalCurrentRevenue, totalPrevRevenue),
        reportChangePct: shownPercent(currentReports.length, previousReports.length),
      },
      topHazard: { name: listed(topHazards) || "N/A", count: topHazardCount },
      topGrowingClients,
      slowestHazards: slowestHazards.map((h) => ({
        hazard: h.hazard,
        avgHours: h.avgHours,
        count: h.count,
      })),
      fastestHazards: fastestHazards.map((h) => ({
        hazard: h.hazard,
        avgHours: h.avgHours,
        count: h.count,
      })),
    }));
  } catch (error) {
    return fromException(request, error, { stage: "load" });
  }
}
