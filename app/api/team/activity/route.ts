import { reportCompletedAt } from "@/lib/analytics/report-period";
import { madeElsewhere } from "@/lib/auth/own-records";
import { NextRequest, NextResponse } from "next/server";
import { getServerSession } from "next-auth";
import { authOptions } from "@/lib/auth";
import { prisma } from "@/lib/prisma";
import type { Role } from "@prisma/client";
import { apiError, fromException } from "@/lib/api-errors";

export type ActivityType =
  | "report_created"
  | "report_updated"
  | "report_completed"
  | "member_joined"
  | "invite_sent"
  | "invite_accepted"
  | "inspection_started"
  | "inspection_submitted"
  | "interview_completed";

export interface ActivityItem {
  id: string;
  type: ActivityType;
  actorId: string;
  actorName: string;
  actorEmail: string;
  actorRole: string;
  description: string;
  timestamp: string;
  metadata?: Record<string, unknown>;
}

const PAGE = 1000;

/** Every matching record, read a page at a time. */
async function everyPage<T extends { id: string }>(
  read: (at: { take: number; orderBy: { id: "asc" }; skip?: number; cursor?: { id: string } }) => Promise<T[]>,
): Promise<T[]> {
  const rows: T[] = [];
  for (;;) {
    const last = rows.at(-1);
    const page = await read({
      take: PAGE,
      orderBy: { id: "asc" },
      ...(last ? { skip: 1, cursor: { id: last.id } } : {}),
    });
    rows.push(...page);
    if (page.length < PAGE) return rows;
  }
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

    const searchParams = request.nextUrl.searchParams;
    const limit = Math.min(Math.max(parseInt(searchParams.get("limit") || "25") || 25, 1), 100);
    const page = Math.max(parseInt(searchParams.get("page") || "1") || 1, 1);
    const dateRange = searchParams.get("dateRange") || "30"; // 7, 30, 90 days
    const roleFilter = searchParams.get("roleFilter") || "ALL"; // ALL, MANAGER, USER
    const userIdParam = searchParams.get("userId") || "";
    const activityTypeFilter = searchParams.get("activityType") || "";

    const days = Math.min(Math.max(parseInt(dateRange, 10) || 30, 7), 90);
    const since = new Date(Date.now() - days * 24 * 60 * 60 * 1000);

    // CLAUDE.md rule 3: re-validate role from DB, not JWT claim
    const currentUser = await prisma.user.findUnique({
      where: { id: session.user.id },
      select: { organizationId: true, role: true },
    });

    if (currentUser?.role !== "ADMIN" && currentUser?.role !== "MANAGER") {
      return apiError(request, {
        code: "FORBIDDEN",
        message: "Forbidden",
        status: 403,
      });
    }

    if (!currentUser?.organizationId) {
      return NextResponse.json({
        activities: [],
        total: 0,
        page,
        limit,
        hasMore: false,
        members: [],
      });
    }

    // Team scope: Admin sees MANAGER + USER (not other ADMINs). Manager sees USER only.
    const { organizationId } = currentUser;
    const roles: Role[] = currentUser.role === "ADMIN" ? ["MANAGER", "USER"] : ["USER"];
    const teamMembers = await everyPage((at) =>
      prisma.user.findMany({
        where: { organizationId, role: { in: roles } },
        select: { id: true, name: true, email: true, role: true, createdAt: true },
        ...at,
      }),
    );

    // Someone who isn't in the team has done nothing in it: asking for them
    // isn't asking for everyone.
    const narrowed = roleFilter !== "ALL" || userIdParam !== "";
    const memberIds = teamMembers
      .filter((m) => roleFilter === "ALL" || m.role === roleFilter)
      .map((m) => m.id)
      .filter((id) => !userIdParam || id === userIdParam);
    const chosen = new Set(memberIds);

    const memberMap = new Map(teamMembers.map((m) => [m.id, m]));
    // The business's own work: not the sample it was given to look at, nor what
    // someone made before joining it.
    const elsewhere = await madeElsewhere(organizationId);
    const ownWork = { userId: { in: memberIds }, NOT: elsewhere };
    const inPeriod = { gte: since };
    /** Whether any of these kinds of event is asked for. */
    const wanted = (...types: ActivityType[]) =>
      !activityTypeFilter || types.some((type) => type === activityTypeFilter);

    // Every record of the period is read before the events are chosen, counted
    // and cut into pages. Cut first, the newest hundred saves would hide events
    // of the kind asked for, and the last page would come too soon.
    const [recentReports, recentInvites, recentInspections, recentInterviews] = await Promise.all([
      wanted("report_created", "report_updated", "report_completed")
        ? everyPage((at) =>
            prisma.report.findMany({
              // A report made earlier can still have been finished in this period.
              where: { ...ownWork, isSample: false, updatedAt: inPeriod },
              select: {
                id: true,
                jobNumber: true,
                title: true,
                clientName: true,
                status: true,
                createdAt: true,
                updatedAt: true,
                completionDate: true,
                lastEditedAt: true,
                userId: true,
                hazardType: true,
              },
              ...at,
            }),
          )
        : [],

      wanted("invite_sent", "invite_accepted")
        ? everyPage((at) =>
            prisma.userInvite.findMany({
              where: { organizationId, OR: [{ createdAt: inPeriod }, { usedAt: inPeriod }] },
              select: {
                id: true,
                email: true,
                role: true,
                usedAt: true,
                createdAt: true,
                createdById: true,
              },
              ...at,
            }),
          )
        : [],

      wanted("inspection_started", "inspection_submitted")
        ? everyPage((at) =>
            prisma.inspection.findMany({
              where: { ...ownWork, OR: [{ createdAt: inPeriod }, { submittedAt: inPeriod }] },
              select: {
                id: true,
                inspectionNumber: true,
                createdAt: true,
                submittedAt: true,
                userId: true,
              },
              ...at,
            }),
          )
        : [],

      wanted("interview_completed")
        ? everyPage((at) =>
            prisma.interviewSession.findMany({
              where: { ...ownWork, status: "COMPLETED", completedAt: inPeriod },
              select: {
                id: true,
                userId: true,
                completedAt: true,
                formTemplateId: true,
              },
              ...at,
            }),
          )
        : [],
    ]);

    const activities: ActivityItem[] = [];

    function addActivity(item: ActivityItem) {
      if (activityTypeFilter && item.type !== activityTypeFilter) return;
      if (item.timestamp < since.toISOString()) return;
      activities.push(item);
    }

    for (const report of recentReports) {
      const member = memberMap.get(report.userId);
      if (!member) continue;

      addActivity({
        id: `report-created-${report.id}`,
        type: "report_created",
        actorId: member.id,
        actorName: member.name || member.email,
        actorEmail: member.email,
        actorRole: member.role,
        description: `created report ${report.jobNumber || report.id.slice(0, 8)}${report.hazardType ? ` (${report.hazardType})` : ""}`,
        timestamp: report.createdAt.toISOString(),
        metadata: {
          reportId: report.id,
          jobNumber: report.jobNumber,
          hazardType: report.hazardType,
          title: report.title,
          clientName: report.clientName,
        },
      });

      const updatedLater =
        report.updatedAt.getTime() - report.createdAt.getTime() > 60_000;
      // Approving a report finishes it too, and archiving it doesn't undo that.
      const completedAt = reportCompletedAt(report);
      if (completedAt) {
        addActivity({
          id: `report-completed-${report.id}`,
          type: "report_completed",
          actorId: member.id,
          actorName: member.name || member.email,
          actorEmail: member.email,
          actorRole: member.role,
          description: `completed report ${report.jobNumber || report.id.slice(0, 8)}`,
          timestamp: completedAt.toISOString(),
          metadata: {
            reportId: report.id,
            jobNumber: report.jobNumber,
            title: report.title,
            clientName: report.clientName,
          },
        });
      } else if (updatedLater) {
        addActivity({
          id: `report-updated-${report.id}-${report.updatedAt.getTime()}`,
          type: "report_updated",
          actorId: member.id,
          actorName: member.name || member.email,
          actorEmail: member.email,
          actorRole: member.role,
          description: `updated report ${report.jobNumber || report.id.slice(0, 8)} (${report.status})`,
          timestamp: report.updatedAt.toISOString(),
          metadata: {
            reportId: report.id,
            jobNumber: report.jobNumber,
            status: report.status,
            title: report.title,
            clientName: report.clientName,
          },
        });
      }
    }

    const chosenEmails = new Set(
      teamMembers.filter((m) => chosen.has(m.id)).map((m) => m.email.toLowerCase()),
    );
    for (const invite of recentInvites) {
      const sender = memberMap.get(invite.createdById);
      if (!sender && currentUser.role !== "ADMIN") continue;
      if (sender && chosen.has(sender.id)) {
        addActivity({
          id: `invite-sent-${invite.id}`,
          type: "invite_sent",
          actorId: sender.id,
          actorName: sender.name || sender.email || "Team",
          actorEmail: sender.email || "",
          actorRole: sender.role,
          description: `invited ${invite.email} as ${invite.role === "USER" ? "Technician" : invite.role === "MANAGER" ? "Manager" : invite.role}`,
          timestamp: invite.createdAt.toISOString(),
          metadata: { inviteEmail: invite.email, inviteRole: invite.role },
        });
      }

      if (invite.usedAt && (!narrowed || chosenEmails.has(invite.email.toLowerCase()))) {
        addActivity({
          id: `invite-accepted-${invite.id}`,
          type: "invite_accepted",
          actorId: invite.email,
          actorName: invite.email,
          actorEmail: invite.email,
          actorRole: invite.role,
          description: `accepted invitation and joined as ${invite.role === "USER" ? "Technician" : invite.role === "MANAGER" ? "Manager" : invite.role}`,
          timestamp: invite.usedAt.toISOString(),
          metadata: { inviteEmail: invite.email, inviteRole: invite.role },
        });
      }
    }

    for (const newMember of teamMembers) {
      if (!chosen.has(newMember.id)) continue;
      addActivity({
        id: `member-joined-${newMember.id}`,
        type: "member_joined",
        actorId: newMember.id,
        actorName: newMember.name || newMember.email,
        actorEmail: newMember.email,
        actorRole: newMember.role,
        description: `joined the team as ${newMember.role === "USER" ? "Technician" : newMember.role === "MANAGER" ? "Manager" : newMember.role}`,
        timestamp: newMember.createdAt.toISOString(),
      });
    }

    for (const inspection of recentInspections) {
      const member = memberMap.get(inspection.userId);
      if (!member) continue;
      const { id, inspectionNumber, createdAt, submittedAt } = inspection;
      const actor = {
        actorId: member.id,
        actorName: member.name || member.email,
        actorEmail: member.email,
        actorRole: member.role,
        metadata: { inspectionId: id, inspectionNumber },
      };

      addActivity({
        id: `inspection-started-${id}`,
        type: "inspection_started",
        ...actor,
        description: `started inspection ${inspectionNumber}`,
        timestamp: createdAt.toISOString(),
      });
      // From when it was submitted, whatever has become of it since.
      if (submittedAt) {
        addActivity({
          id: `inspection-submitted-${id}`,
          type: "inspection_submitted",
          ...actor,
          description: `submitted inspection ${inspectionNumber}`,
          timestamp: submittedAt.toISOString(),
        });
      }
    }

    for (const interview of recentInterviews) {
      const member = memberMap.get(interview.userId);
      const completedAt = interview.completedAt;
      if (!member || !completedAt) continue;
      addActivity({
        id: `interview-completed-${interview.id}`,
        type: "interview_completed",
        actorId: member.id,
        actorName: member.name || member.email,
        actorEmail: member.email,
        actorRole: member.role,
        description: "completed guided interview",
        timestamp: completedAt.toISOString(),
        metadata: {
          interviewSessionId: interview.id,
          formTemplateId: interview.formTemplateId,
        },
      });
    }

    activities.sort(
      (a, b) =>
        // Two at the same moment keep one order, so no page repeats or skips one.
        new Date(b.timestamp).getTime() - new Date(a.timestamp).getTime() || (a.id < b.id ? -1 : 1),
    );

    const total = activities.length;
    const offset = (page - 1) * limit;
    const paginated = activities.slice(offset, offset + limit);

    const membersForFilter = teamMembers.map((m) => ({
      id: m.id,
      name: m.name || m.email,
      email: m.email,
      role: m.role,
    }));

    return NextResponse.json({
      activities: paginated,
      total,
      page,
      limit,
      hasMore: offset + limit < total,
      dateRangeDays: days,
      members: membersForFilter,
    });
  } catch (error) {
    return fromException(request, error, { stage: "team-activity" });
  }
}
