/** The database side of the analytics filters: whose reports, which, and all of them. */
import type { Prisma } from "@prisma/client";
import { prisma } from "@/lib/prisma";
import { NAMED_HAZARDS } from "@/lib/analytics/report-period";

const PAGE = 1000;

/**
 * Every matching row, read a page at a time. A single capped query left the
 * rest out of the totals without saying so. The pages are read as the database
 * stood at one moment, so a change made meanwhile is wholly in the total or
 * wholly out of it. Read them through the client handed to `read`. Callers sort
 * the result: the pages themselves are in id order.
 */
export async function everyRow<T extends { id: string }>(
  read: (
    page: {
      take: number;
      orderBy: { id: "asc" };
      skip?: number;
      cursor?: { id: string };
    },
    db: Prisma.TransactionClient,
  ) => Promise<T[]>,
): Promise<T[]> {
  return prisma.$transaction(
    async (tx) => {
      const rows: T[] = [];
      for (;;) {
        const last = rows.at(-1);
        const page = await read(
          {
            take: PAGE,
            orderBy: { id: "asc" },
            ...(last ? { skip: 1, cursor: { id: last.id } } : {}),
          },
          tx,
        );
        for (const row of page) rows.push(row);
        if (page.length < PAGE) return rows;
      }
    },
    { isolationLevel: "RepeatableRead", maxWait: 10_000, timeout: 30_000 },
  );
}

const STATUSES = ["DRAFT", "PENDING", "APPROVED", "COMPLETED", "ARCHIVED"] as const;

/**
 * The hazard and status filters as a condition. Hazards are stored in more than
 * one form ("Water", "WATER", "water damage"), so they match on how they start.
 * Null for a status there isn't: leaving it out would answer for every report.
 */
export function reportFilters(filters: {
  hazardType?: string | null;
  status?: string | null;
}): Prisma.ReportWhereInput | null {
  const and: Prisma.ReportWhereInput[] = [];
  const startsWith = (hazard: string): Prisma.ReportWhereInput => ({
    hazardType: { startsWith: hazard, mode: "insensitive" },
  });
  const hazard = filters.hazardType?.toLowerCase();
  if (hazard) {
    const named = Object.values(NAMED_HAZARDS);
    and.push(
      hazard === "other"
        ? { NOT: { OR: named.flat().map(startsWith) } }
        : { OR: (named.find((starts) => starts.includes(hazard)) ?? [hazard]).map(startsWith) },
    );
  }
  if (filters.status) {
    const status = STATUSES.find((s) => s === filters.status);
    if (!status) return null;
    and.push({ status });
  }
  return and.length > 0 ? { AND: and } : {};
}

type Target =
  | { ok: true; userId: string }
  | { ok: false; code: "FORBIDDEN" | "VALIDATION"; status: 400 | 403; message: string };

/**
 * Whose reports a request may total: the caller's, or a team member's when the
 * caller's role in the database allows it. An admin may choose managers and
 * technicians, a manager technicians only.
 */
export async function analyticsTarget(
  callerId: string,
  memberId: string | null | undefined,
): Promise<Target> {
  if (!memberId || memberId === callerId) return { ok: true, userId: callerId };
  const refuse = (message: string): Target => ({ ok: false, code: "FORBIDDEN", status: 403, message });

  const caller = await prisma.user.findUnique({
    where: { id: callerId },
    select: { organizationId: true, role: true },
  });
  if (caller?.role !== "ADMIN" && caller?.role !== "MANAGER") {
    return refuse("Only Admins and Managers can view other team members' analytics");
  }
  if (!caller.organizationId) {
    return { ok: false, code: "VALIDATION", status: 400, message: "You are not part of an organization" };
  }
  const member = await prisma.user.findUnique({
    where: { id: memberId },
    select: { organizationId: true, role: true },
  });
  if (!member || member.organizationId !== caller.organizationId) {
    return refuse("User not found or not in your organization");
  }
  if (caller.role === "ADMIN" && member.role === "ADMIN") {
    return refuse("Cannot view other Admin accounts");
  }
  if (caller.role === "MANAGER" && member.role !== "USER") {
    return refuse("Managers can only view Technicians' analytics");
  }
  return { ok: true, userId: memberId };
}
