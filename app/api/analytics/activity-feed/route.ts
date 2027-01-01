import type { Prisma } from "@prisma/client";
import { madeElsewhere } from "@/lib/auth/own-records";
import { NextRequest, NextResponse } from "next/server";
import { getServerSession } from "next-auth";
import { authOptions } from "@/lib/auth";
import { apiError, fromException } from "@/lib/api-errors";
import { reportEvent, reportPeriod } from "@/lib/analytics/report-period";
import { everyRow, askedFilters, askedNumber, readAsOf, TargetRefused, targetReports, type Whose } from "@/lib/analytics/report-query";

/**
 * GET /api/analytics/activity-feed
 * Report creation, completion and updates: those of everyone the reader may
 * see when no person is named, or that person's own. Naming yourself asks for
 * your own.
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
    const limit = askedNumber(searchParams, "limit", { otherwise: 50, most: 100 });
    if (limit === null) {
      return apiError(request, {
        code: "VALIDATION",
        message: "limit must be a whole number above 0",
        status: 400,
      });
    }
    const userIdParam = searchParams.get("userId");

    // Whose activity each role sees, the same whether or not a person is named.
    // Anyone else, or someone in no business, has only their own. Worked out in
    // the read itself, so that someone who moves meanwhile isn't looked for by
    // where they were.
    let wholeBusiness = false;
    const own = targetReports(session.user.id, userIdParam);
    const whose: Whose = async (db) => {
      const reader = await db.user.findUnique({
        where: { id: session.user.id },
        select: { organizationId: true, role: true },
      });
      const others: Prisma.UserWhereInput | null =
        reader?.role === "ADMIN" ? { role: { not: "ADMIN" } } : reader?.role === "MANAGER" ? { role: "USER" } : null;
      const organizationId = reader?.organizationId;
      wholeBusiness = !userIdParam && !!others && !!organizationId;
      if (userIdParam || !others || !organizationId) return own(db);
      return {
        isSample: false,
        user: { organizationId, OR: [{ id: session.user.id }, others] },
        // Less what they made for another business before joining this one, by
        // the same list of people as the reports are read by.
        NOT: await madeElsewhere(organizationId, db),
      };
    };

    // The same period and filters as the figures beside it.
    const period = reportPeriod({
      dateRange: searchParams.get("dateRange") || "30days",
      from: searchParams.get("from"),
      to: searchParams.get("to"),
      timeZone: searchParams.get("timeZone"),
    });
    const filters = askedFilters(searchParams, ["limit"]);
    if (!period || !filters) {
      return apiError(request, {
        code: "VALIDATION",
        message: filters
          ? "Choose a listed date range, or a start date on or before the end date"
          : "Choose a listed status, and give each filter once, with a value",
        status: 400,
      });
    }
    // Each report shows one event, on the day it happened. Any of its three
    // dates may be that day, so a report with one of them in the period is read,
    // and the event itself decides whether and where it is listed.
    const during = { gte: period.start, lte: period.end };

    const select = {
      id: true,
      title: true,
      clientName: true,
      status: true,
      createdAt: true,
      completionDate: true,
      lastEditedAt: true,
      hazardType: true,
      user: {
        select: {
          id: true,
          name: true,
          email: true,
          role: true,
        },
      },
    };
    // Two stamps. `asOf` is of the reports the figures beside it are made from,
    // so the page can tell whether its cards agree. `feedAsOf` is of the reports
    // listed here, which for a whole business are other people's too.
    const {
      read: { read: reports, asOf: feedAsOf },
      asOf,
    } = await readAsOf(own, () => readAsOf(whose, () => everyRow(whose, filters.hazardType, (page, db, where) =>
      db.report.findMany({
        where: {
          AND: [
            where,
            filters.status,
            {
              OR: [
                { completionDate: during },
                { lastEditedAt: during },
                { createdAt: during },
              ],
            },
          ],
        },
        ...page,
        select,
      }),
    )));
    const verbs = { completed: "Completed", updated: "Updated", created: "Created" };
    const events = reports
      .map((report) => ({ report, ...reportEvent(report) }))
      .filter(({ at }) => at >= period.start && at <= period.end)
      .sort((a, b) => b.at.getTime() - a.at.getTime());
    const activities = events
      .slice(0, limit)
      .map(({ report, type, at }) => ({
        id: `${report.id}-${type}`,
        type,
        description: `${verbs[type]} report: ${report.title || report.clientName}`,
        timestamp: at.toISOString(),
        user: report.user,
        report: {
          id: report.id,
          title: report.title,
          clientName: report.clientName,
          status: report.status,
        },
      }));

    return NextResponse.json({
      asOf,
      feedAsOf,
      wholeBusiness,
      activities,
      total: events.length,
    });
  } catch (err) {
    if (err instanceof TargetRefused) return apiError(request, err.target);
    return fromException(request, err, { stage: "load" });
  }
}
