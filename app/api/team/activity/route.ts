import { reportCompletedAt } from "@/lib/analytics/report-period";
import { madeElsewhere } from "@/lib/auth/own-records";
import { isInstantUnreceiptedInvite, isMarkedRoleChangeAudit } from "@/lib/billing/invite-membership";
import { canonicalEmail } from "@/lib/email-identity";
import { NextRequest, NextResponse } from "next/server";
import { getServerSession } from "next-auth";
import { authOptions } from "@/lib/auth";
import { prisma } from "@/lib/prisma";
import type { Prisma, Role } from "@prisma/client";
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
const DAY = 24 * 60 * 60 * 1000;

const roleName = (role: string) => (role === "USER" ? "Technician" : role === "MANAGER" ? "Manager" : role);

/** How an invitation reads, by what is on record of its email. */
function invitedText(email: string, role: string, delivery: string | undefined): string {
  const as = `${email} as ${roleName(role)}`;
  if (delivery === "SENT") return `invited ${as}`;
  if (delivery === "FAILED") return `created an invitation for ${as}, but its email wasn't sent`;
  if (delivery) return `created an invitation for ${as}. Its email isn't confirmed yet`;
  return `created an invitation for ${as}`;
}

type Place = Pick<ActivityItem, "timestamp" | "id">;
/** Newest first. Two at the same moment keep one order, so no page repeats or skips one. */
const inOrder = (a: Place, b: Place) =>
  a.timestamp === b.timestamp ? (a.id < b.id ? -1 : a.id > b.id ? 1 : 0) : a.timestamp > b.timestamp ? -1 : 1;

/** The last event of the page before, as that page gave it. */
function placeAfter(cursor: string): Place | null {
  const [, timestamp, id] = /^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z)_(.+)$/.exec(cursor) ?? [];
  if (!timestamp || !id) return null;
  // A day there isn't, such as 31 February, isn't a place in the list either.
  const at = new Date(timestamp);
  return !Number.isNaN(at.getTime()) && at.toISOString() === timestamp ? { timestamp, id } : null;
}

const ACTIVITY_TYPES: ActivityType[] = [
  "report_created",
  "report_updated",
  "report_completed",
  "member_joined",
  "invite_sent",
  "invite_accepted",
  "inspection_started",
  "inspection_submitted",
  "interview_completed",
];

/**
 * What a request asks for. Null for anything given twice or that isn't one of
 * the choices: guessing at it would answer for something nobody asked.
 */
function askedOf(params: URLSearchParams) {
  const names = [...params.keys()];
  if (new Set(names).size < names.length) return null;
  const limit = params.get("limit") || "25";
  const days = params.get("dateRange") || "30";
  const role = params.get("roleFilter") || "ALL";
  const type = params.get("activityType") || "";
  if (!/^\d+$/.test(limit) || Number(limit) < 1) return null;
  if (!["7", "30", "90"].includes(days) || !["ALL", "MANAGER", "USER"].includes(role)) return null;
  if (type && !ACTIVITY_TYPES.some((known) => known === type)) return null;
  return {
    limit: Math.min(Number(limit), 100),
    days: Number(days),
    roleFilter: role,
    userIdParam: params.get("userId") || "",
    activityTypeFilter: type,
  };
}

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
    const asked = askedOf(searchParams);
    if (!asked) {
      return apiError(request, {
        code: "VALIDATION",
        message: "Choose a listed range, role and type, and give each once. limit must be a whole number above 0",
        status: 400,
      });
    }
    const cursor = searchParams.get("cursor");
    const after = cursor ? placeAfter(cursor) : null;
    if (cursor && !after) {
      return apiError(request, {
        code: "VALIDATION",
        message: "That page isn't there any more. Refresh to start again",
        status: 400,
      });
    }
    const since = new Date(Date.now() - asked.days * 24 * 60 * 60 * 1000);

    // Who is in the team, what each of them made elsewhere, and the work itself
    // are all read as the database stood at one moment. Somebody who moves
    // meanwhile is wholly in it or wholly out of it.
    return await prisma.$transaction(
      (tx) => teamActivity(tx, request, session.user.id, { ...asked, since, after }),
      { isolationLevel: "RepeatableRead", maxWait: 10_000, timeout: 30_000 },
    );
  } catch (error) {
    return fromException(request, error, { stage: "team-activity" });
  }
}

async function teamActivity(
  tx: Prisma.TransactionClient,
  request: NextRequest,
  userId: string,
  {
    limit, days, roleFilter, userIdParam, activityTypeFilter, since, after,
  }: NonNullable<ReturnType<typeof askedOf>> & { since: Date; after: Place | null },
): Promise<NextResponse> {
  // CLAUDE.md rule 3: re-validate role from DB, not JWT claim
  const currentUser = await tx.user.findUnique({
    where: { id: userId },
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
      limit,
      nextCursor: null,
      members: [],
    });
  }

  // Team scope: Admin sees MANAGER + USER (not other ADMINs). Manager sees USER only.
  const { organizationId } = currentUser;
  const roles: Role[] = currentUser.role === "ADMIN" ? ["MANAGER", "USER"] : ["USER"];
  const teamMembers = await everyPage((at) =>
    tx.user.findMany({
      where: { organizationId, role: { in: roles } },
      select: {
        id: true, name: true, email: true, role: true, createdAt: true, organizationLeftAt: true,
      },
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
  const elsewhere = await madeElsewhere(organizationId, tx);
  const ownWork = { userId: { in: memberIds }, NOT: elsewhere };
  // A report someone chosen worked on may have been made by someone who isn't.
  const teamWork = { userId: { in: teamMembers.map((m) => m.id) }, NOT: elsewhere };
  const inPeriod = { gte: since };
  /** Whether any of these kinds of event is asked for. */
  const wanted = (...types: ActivityType[]) =>
    !activityTypeFilter || types.some((type) => type === activityTypeFilter);

  // Every record of the period is read before the events are chosen, counted
  // and cut into pages. Cut first, the newest hundred saves would hide events
  // of the kind asked for, and the last page would come too soon.
  const recentReports =
    wanted("report_created", "report_updated", "report_completed")
      ? await everyPage((at) =>
          tx.report.findMany({
            // A report made earlier can still have been finished in this period.
            // A summary or an export saves it too, and is nobody's work on it.
            where: {
              ...teamWork,
              isSample: false,
              OR: [{ createdAt: inPeriod }, { lastEditedAt: inPeriod }, { completionDate: inPeriod }],
            },
            select: {
              id: true,
              jobNumber: true,
              title: true,
              clientName: true,
              status: true,
              createdAt: true,
              completionDate: true,
              lastEditedAt: true,
              lastEditedBy: true,
              userId: true,
              hazardType: true,
            },
            ...at,
          }),
        )
      : [];

  const recentInvites =
    wanted("invite_sent", "invite_accepted", "member_joined")
      ? await everyPage((at) =>
          tx.userInvite.findMany({
            where: { organizationId, OR: [{ createdAt: inPeriod }, { usedAt: { not: null } }] },
            select: {
              id: true,
              email: true,
              role: true,
              usedAt: true,
              createdAt: true,
              createdById: true,
              acceptedUserId: true,
              acceptanceProvider: true,
            },
            ...at,
          }),
        )
      : [];

  const recentInspections =
    wanted("inspection_started", "inspection_submitted")
      ? await everyPage((at) =>
          tx.inspection.findMany({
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
      : [];

  const recentInterviews =
    wanted("interview_completed")
      ? await everyPage((at) =>
          tx.interviewSession.findMany({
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
      : [];

  const activities: ActivityItem[] = [];

  function addActivity(item: ActivityItem) {
    if (activityTypeFilter && item.type !== activityTypeFilter) return;
    if (item.timestamp < since.toISOString()) return;
    activities.push(item);
  }

  for (const report of recentReports) {
    const member = memberMap.get(report.userId);
    if (!member) continue;

    if (chosen.has(member.id)) addActivity({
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

    // Approving a report finishes it too, and archiving it doesn't undo that.
    const completedAt = reportCompletedAt(report);
    if (completedAt && chosen.has(member.id)) {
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
    }

    // Worked on later, finished or not, however soon after. The save that
    // finished it carries the finish's own time.
    const edited = report.lastEditedAt;
    if (
      edited &&
      edited > report.createdAt &&
      edited.getTime() !== completedAt?.getTime()
    ) {
      // An older edit has no name on it. One by somebody the reader isn't shown
      // isn't put down to the report's maker.
      const editor = report.lastEditedBy ? memberMap.get(report.lastEditedBy) : member;
      if (!editor || !chosen.has(editor.id)) continue;
      addActivity({
        id: `report-updated-${report.id}-${edited.getTime()}`,
        type: "report_updated",
        actorId: editor.id,
        actorName: editor.name || editor.email,
        actorEmail: editor.email,
        actorRole: editor.role,
        description: `updated report ${report.jobNumber || report.id.slice(0, 8)} (${report.status})`,
        timestamp: edited.toISOString(),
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

  // Changing a member's role leaves a used invitation behind it. Nobody was
  // invited, and nobody accepted anything.
  const invites = recentInvites.filter((i) => !isMarkedRoleChangeAudit(i) && !isInstantUnreceiptedInvite(i));
  const memberByEmail = new Map(teamMembers.map((m) => [canonicalEmail(m.email), m]));
  /** Who accepted an invitation. Older ones recorded only the address, which someone else may have had. */
  const acceptedBy = (invite: (typeof invites)[number]) => {
    if (invite.acceptedUserId) return memberMap.get(invite.acceptedUserId);
    const member = memberByEmail.get(invite.email);
    return member && invite.usedAt && invite.usedAt.getTime() >= member.createdAt.getTime() - DAY ? member : undefined;
  };

  const sent = invites.filter((i) => i.createdAt >= since && chosen.has(i.createdById));
  const deliveries = sent.length && wanted("invite_sent")
    ? await everyPage((at) =>
        tx.outboundEmailDelivery.findMany({
          where: {
            kind: "TEAM_INVITE_NEW",
            recipient: { in: [...new Set(sent.map((i) => i.email))] },
            createdAt: inPeriod,
          },
          select: { id: true, idempotencyKey: true, recipient: true, status: true, createdAt: true },
          ...at,
        }),
      )
    : [];
  /** What became of an invitation's email: the one its sender's request made before the next invitation. */
  const deliveryOf = (invite: (typeof invites)[number]): string | undefined => {
    const next = Math.min(
      ...sent
        .filter((i) => i.email === invite.email && i.createdAt > invite.createdAt)
        .map((i) => i.createdAt.getTime()),
    );
    return deliveries.find(
      (d) =>
        d.recipient === invite.email &&
        d.idempotencyKey.startsWith(`team-invite-new:${invite.createdById}:`) &&
        d.createdAt >= invite.createdAt &&
        d.createdAt.getTime() < next,
    )?.status;
  };

  const joined = new Map<string, { at: Date; role: string }>();
  for (const invite of invites) {
    const accepted = acceptedBy(invite);
    if (accepted && invite.usedAt && invite.usedAt > (joined.get(accepted.id)?.at ?? new Date(0))) {
      joined.set(accepted.id, { at: invite.usedAt, role: invite.role });
    }

    // A manager is shown technicians only: whoever invited one, that they
    // accepted is theirs to see.
    const sender = memberMap.get(invite.createdById);
    if (!sender && !accepted && currentUser.role !== "ADMIN") continue;
    if (sender && chosen.has(sender.id)) {
      addActivity({
        id: `invite-sent-${invite.id}`,
        type: "invite_sent",
        actorId: sender.id,
        actorName: sender.name || sender.email || "Team",
        actorEmail: sender.email || "",
        actorRole: sender.role,
        description: invitedText(invite.email, invite.role, deliveryOf(invite)),
        timestamp: invite.createdAt.toISOString(),
        metadata: { inviteEmail: invite.email, inviteRole: invite.role },
      });
    }

    if (invite.usedAt && (!narrowed || (accepted && chosen.has(accepted.id)))) {
      addActivity({
        id: `invite-accepted-${invite.id}`,
        type: "invite_accepted",
        // Nobody, rather than an address, when the account isn't known.
        actorId: accepted?.id ?? invite.acceptedUserId ?? "",
        actorName: accepted?.name || invite.email,
        actorEmail: invite.email,
        actorRole: invite.role,
        description: `accepted invitation and joined as ${roleName(invite.role)}`,
        timestamp: invite.usedAt.toISOString(),
        metadata: { inviteEmail: invite.email, inviteRole: invite.role },
      });
    }
  }

  for (const newMember of teamMembers) {
    if (!chosen.has(newMember.id)) continue;
    // When they joined and as what is on the invitation they accepted. Their
    // role may have changed since, and isn't said when it isn't on record.
    const accepted = joined.get(newMember.id);
    // Someone here from another business joined after their account was made.
    if (!accepted && newMember.organizationLeftAt) continue;
    addActivity({
      id: `member-joined-${newMember.id}`,
      type: "member_joined",
      actorId: newMember.id,
      actorName: newMember.name || newMember.email,
      actorEmail: newMember.email,
      actorRole: accepted?.role ?? newMember.role,
      description: `joined the team${accepted ? ` as ${roleName(accepted.role)}` : ""}`,
      timestamp: (accepted?.at ?? newMember.createdAt).toISOString(),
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

  activities.sort(inOrder);

  const total = activities.length;
  // From where the page before ended, and not after a count of events: new
  // ones at the top would push some onto the next page a second time.
  const left = after ? activities.filter((a) => inOrder(after, a) < 0) : activities;
  const paginated = left.slice(0, limit);
  const last = paginated.at(-1);

  const membersForFilter = teamMembers.map((m) => ({
    id: m.id,
    name: m.name || m.email,
    email: m.email,
    role: m.role,
  }));

  return NextResponse.json({
    activities: paginated,
    total,
    /** How many come after this page. */
    remaining: left.length - paginated.length,
    limit,
    nextCursor: last && left.length > limit ? `${last.timestamp}_${last.id}` : null,
    dateRangeDays: days,
    members: membersForFilter,
  });
}
