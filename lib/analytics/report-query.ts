/** The database side of the analytics filters: whose reports, which, and all of them. */
import { createHash } from "node:crypto";
import type { Prisma } from "@prisma/client";
import { prisma } from "@/lib/prisma";
import { hazardName, NAMED_HAZARDS, reportRevenue } from "@/lib/analytics/report-period";

const PAGE = 1000;

/**
 * Whether a report's hazard is the one the filter asks for, going by the name
 * the page gives it. The database can only compare the text as it was stored,
 * and "WATER_DAMAGE", " Water" and "water damage" are all Water.
 */
export function hazardMatches(stored: string | null, wanted: string | null | undefined): boolean {
  if (!wanted) return true;
  const name = hazardName(stored);
  return wanted.toLowerCase() === "other"
    ? !Object.hasOwn(NAMED_HAZARDS, name)
    : name === hazardName(wanted);
}

/**
 * Every matching row, read a page at a time. A single capped query left the
 * rest out of the totals without saying so. The pages are read as the database
 * stood at one moment, so a change made meanwhile is wholly in the total or
 * wholly out of it. Read them through the client handed to `read`. Callers sort
 * the result: the pages themselves are in id order. The hazard filter is applied
 * here, so every caller says which one, or none.
 */
export async function everyRow<T extends { id: string; hazardType: string | null }>(
  hazardType: string | null | undefined,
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
        if (page.length < PAGE) return rows.filter((row) => hazardMatches(row.hazardType, hazardType));
      }
    },
    { isolationLevel: "RepeatableRead", maxWait: 10_000, timeout: 30_000 },
  );
}

const STATUSES = ["DRAFT", "PENDING", "APPROVED", "COMPLETED", "ARCHIVED"] as const;

/**
 * The status filter as a condition. Null for a status there isn't: leaving it
 * out would answer for every report.
 */
export function statusFilter(asked: string | null | undefined): Prisma.ReportWhereInput | null {
  if (!asked) return {};
  const status = STATUSES.find((s) => s === asked);
  return status ? { status } : null;
}

/**
 * Stands for the reports behind a set of figures as they were read. The page
 * hands it back with an export, so a file never quietly differs from the
 * figures it was asked for beside.
 */
export function figuresVersion(
  reports: Array<{
    id: string;
    status: string;
    hazardType: string | null;
    insuranceType: string | null;
    clientName: string | null;
    client: { name: string | null } | null;
    totalCost: number | null;
    estimates: Array<{ totalIncGST: number | null }>;
  }>,
): string {
  const rows = reports
    .map((r) => [
      r.id, r.status, r.hazardType, r.insuranceType, r.client?.name || r.clientName, reportRevenue(r),
    ])
    .sort((a, b) => (String(a[0]) < String(b[0]) ? -1 : 1));
  return createHash("sha256").update(JSON.stringify(rows)).digest("hex");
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
