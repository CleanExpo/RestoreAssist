import { NextRequest, NextResponse } from "next/server";
import { getServerSession } from "next-auth";
import { authOptions } from "@/lib/auth";
import { prisma } from "@/lib/prisma";
import { assertInspectionReadable } from "@/lib/auth/assert-tenancy";
import { apiError, fromException } from "@/lib/api-errors";
import { canSeeMoney } from "@/lib/auth/redact-money";
import { auditRowsFor } from "@/lib/auth/job-history-visibility";
import { EMAIL_LABEL } from "@/lib/crm/client-timeline";
import { OLD_EMAIL_SELECT, clientsForOldEmails } from "@/lib/crm/old-email-client";

const MAX_EMAILS = 200;

type RouteContext = {
  params: Promise<{ id: string }>;
};

// GET - Returns AuditLog entries and the client emails sent for an inspection
// (most recent first)
export async function GET(request: NextRequest, context: RouteContext) {
  try {
    const session = await getServerSession(authOptions);
    if (!session?.user?.id) {
      return apiError(request, {
        code: "UNAUTHORIZED",
        message: "Unauthorized",
        status: 401,
      });
    }

    const { id } = await context.params;

    // RA-1711 batch 4 — adopt shared tenancy helper.
    const tenancy = await assertInspectionReadable(session, id);
    if (!tenancy.ok) {
      return NextResponse.json(
        { error: tenancy.reason },
        { status: tenancy.status },
      );
    }

    // Fetch audit log entries — exclude large change-diff fields
    const entries = await prisma.auditLog.findMany({
      where: auditRowsFor({ inspectionId: id }, await canSeeMoney(session)),
      orderBy: { timestamp: "desc" },
      take: 20,
      select: {
        id: true,
        action: true,
        entityType: true,
        entityId: true,
        device: true,
        userId: true,
        timestamp: true,
      },
    });

    // Resolve user names in a single query
    const userIds = [...new Set(entries.map((e) => e.userId))];
    const users = await prisma.user.findMany({
      where: { id: { in: userIds } },
      select: { id: true, name: true },
      take: userIds.length,
    });
    const userMap: Record<string, string | null> = {};
    for (const u of users) {
      userMap[u.id] = u.name;
    }

    // RA-9187: an email stays on the job it was sent for, even when no client's
    // history can show it. The address is not returned.
    const emails = await prisma.clientCommsLog.findMany({
      where: { inspectionId: id, channel: "EMAIL", status: "SENT" },
      select: { ...OLD_EMAIL_SELECT, recipientClientId: true, eventType: true },
      orderBy: { createdAt: "desc" },
      take: MAX_EMAILS,
    });
    const oldEmailClients = await clientsForOldEmails(
      emails.filter((e) => e.recipientClientId === null),
    );
    const emailActivity = emails.map((e) => {
      const label = EMAIL_LABEL[e.eventType] ?? "Update emailed";
      const known = e.recipientClientId ?? oldEmailClients.get(e.id);
      return {
        id: `email-${e.id}`,
        action: known ? label : `${label} (client not recorded)`,
        entityType: null,
        entityId: null,
        device: null,
        createdAt: e.createdAt.toISOString(),
        userName: null,
      };
    });

    const auditActivity = entries.map((entry) => ({
      id: entry.id,
      action: entry.action,
      entityType: entry.entityType,
      entityId: entry.entityId,
      device: entry.device,
      createdAt: entry.timestamp.toISOString(),
      userName: userMap[entry.userId] ?? null,
    }));

    const activity = [...auditActivity, ...emailActivity].sort((a, b) =>
      b.createdAt.localeCompare(a.createdAt),
    );

    return NextResponse.json({ activity });
  } catch (error) {
    return fromException(request, error, { stage: "inspection:activity" });
  }
}
