import type { Prisma } from "@prisma/client";
import { ownRecords } from "@/lib/auth/own-records";
import { NextRequest, NextResponse } from "next/server";
import { getServerSession } from "next-auth";
import { authOptions } from "@/lib/auth";
import { prisma } from "@/lib/prisma";
import { apiError, fromException } from "@/lib/api-errors";
import { reportPeriod } from "@/lib/analytics/report-period";
import { reportFilters } from "@/lib/analytics/report-query";

/**
 * GET /api/analytics/activity-feed
 * Returns team activity feed (report creation, completion, updates)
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
    const limit = Number(searchParams.get("limit") || "50");
    if (!Number.isInteger(limit) || limit < 1) {
      return apiError(request, {
        code: "VALIDATION",
        message: "limit must be a whole number above 0",
        status: 400,
      });
    }
    const userIdParam = searchParams.get("userId");

    // Get user's organization
    const currentUser = await prisma.user.findUnique({
      where: { id: session.user.id },
      select: { organizationId: true, role: true },
    });

    if (!currentUser?.organizationId) {
      return apiError(request, {
        code: "VALIDATION",
        message: "You are not part of an organization",
        status: 400,
      });
    }

    // Determine target user
    let targetUserId: string | null = null;
    if (userIdParam && userIdParam !== session.user.id) {
      const isAdmin = currentUser.role === "ADMIN";
      const isManager = currentUser.role === "MANAGER";

      if (!isAdmin && !isManager) {
        return apiError(request, {
          code: "FORBIDDEN",
          message:
            "Only Admins and Managers can view other team members' activity",
          status: 403,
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
          message: "Managers can only view Technicians' activity",
          status: 403,
        });
      }

      targetUserId = userIdParam;
    }

    // Build where clause
    const where: Prisma.ReportWhereInput = {};
    if (targetUserId) {
      Object.assign(where, await ownRecords(targetUserId));
    } else {
      // Get all users in the organization
      const orgUsers = await prisma.user.findMany({
        where: { organizationId: currentUser.organizationId },
        select: { id: true, organizationLeftAt: true },
        take: 500, // CLAUDE.md rule 4
      });
      // Someone who left another business before joining has records that stay
      // with that business, so theirs are narrowed one by one.
      const movedHere = orgUsers.filter((u) => u.organizationLeftAt);
      where.OR = [
        { userId: { in: orgUsers.filter((u) => !u.organizationLeftAt).map((u) => u.id) } },
        ...(await Promise.all(movedHere.map((u) => ownRecords(u.id)))),
      ];
    }

    // The same period and filters as the figures beside it.
    const period = reportPeriod({
      dateRange: searchParams.get("dateRange") || "30days",
      from: searchParams.get("from"),
      to: searchParams.get("to"),
      timeZone: searchParams.get("timeZone"),
    });
    const filters = reportFilters({
      hazardType: searchParams.get("hazardType"),
      status: searchParams.get("status"),
    });
    if (!period || !filters) {
      return apiError(request, {
        code: "VALIDATION",
        message: filters
          ? "Choose a listed date range, or a start date on or before the end date"
          : "Choose a listed status",
        status: 400,
      });
    }
    // Each report shows one event, on the day it happened: its completion, or
    // else its last change. The newest are chosen by that day, whichever it is.
    const during = { gte: period.start, lte: period.end };
    const completed = { status: "COMPLETED" as const, completionDate: { not: null } };
    const shown = (event: Prisma.ReportWhereInput) => ({ AND: [where, filters, event] });

    // Fetch recent reports with user info
    const select = {
      id: true,
      title: true,
      clientName: true,
      status: true,
      createdAt: true,
      updatedAt: true,
      completionDate: true,
      userId: true,
      user: {
        select: {
          id: true,
          name: true,
          email: true,
          role: true,
        },
      },
    };
    const take = Math.min(limit, 100);
    const reports = (
      await Promise.all([
        prisma.report.findMany({
          where: shown({ AND: [completed, { completionDate: during }] }),
          select,
          orderBy: { completionDate: "desc" },
          take,
        }),
        prisma.report.findMany({
          where: shown({ NOT: completed, updatedAt: during }),
          select,
          orderBy: { updatedAt: "desc" },
          take,
        }),
      ])
    ).flat();

    // Format activity feed items
    const activities = reports.map((report) => {
      const user = report.user;
      let activityType: string;
      let description: string;
      let timestamp: Date;

      if (report.completionDate && report.status === "COMPLETED") {
        activityType = "completed";
        description = `Completed report: ${report.title || report.clientName}`;
        timestamp = report.completionDate;
      } else if (
        report.updatedAt.getTime() - report.createdAt.getTime() >
        60000
      ) {
        // Updated (more than 1 minute after creation)
        activityType = "updated";
        description = `Updated report: ${report.title || report.clientName}`;
        timestamp = report.updatedAt;
      } else {
        activityType = "created";
        description = `Created report: ${report.title || report.clientName}`;
        timestamp = report.createdAt;
      }

      return {
        id: `${report.id}-${activityType}`,
        type: activityType,
        description,
        timestamp: timestamp.toISOString(),
        user: {
          id: user.id,
          name: user.name,
          email: user.email,
          role: user.role,
        },
        report: {
          id: report.id,
          title: report.title,
          clientName: report.clientName,
          status: report.status,
        },
      };
    });

    // Sort by timestamp (most recent first)
    activities.sort(
      (a, b) =>
        new Date(b.timestamp).getTime() - new Date(a.timestamp).getTime(),
    );
    activities.splice(take);

    return NextResponse.json({
      activities,
      total: activities.length,
    });
  } catch (err) {
    return fromException(request, err, { stage: "load" });
  }
}
