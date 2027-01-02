/** The database side of the analytics filters: whose reports, which, and all of them. */
import { createHash, randomUUID } from "node:crypto";
import type { Prisma } from "@prisma/client";
import { ownRecords } from "@/lib/auth/own-records";
import { prisma } from "@/lib/prisma";
import {
  hazardName,
  NAMED_HAZARDS,
  reportCompletedAt,
  type ReportPeriod,
} from "@/lib/analytics/report-period";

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
 *
 * Whose reports they are is worked out in that same read. Someone who leaves or
 * joins a business meanwhile would otherwise be looked for by where they were.
 */
export async function everyRow<T extends { id: string; hazardType: string | null }>(
  whose: Whose,
  hazardType: string | null | undefined,
  read: (
    page: {
      take: number;
      orderBy: { id: "asc" };
      skip?: number;
      cursor?: { id: string };
    },
    db: Prisma.TransactionClient,
    own: Prisma.ReportWhereInput,
  ) => Promise<T[]>,
): Promise<T[]> {
  return prisma.$transaction(
    async (tx) => {
      const own = await whose(tx);
      const rows: T[] = [];
      let last: T | undefined;
      for (;;) {
        const page = await read(
          {
            take: PAGE,
            orderBy: { id: "asc" },
            ...(last ? { skip: 1, cursor: { id: last.id } } : {}),
          },
          tx,
          own,
        );
        // Only the rows asked for are kept: two kilobytes each at most, so twenty
        // thousand reports in one period take under 40 MB.
        for (const row of page) if (hazardMatches(row.hazardType, hazardType)) rows.push(row);
        if (page.length < PAGE) return rows;
        last = page.at(-1);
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
  if (asked === null || asked === undefined) return {};
  const status = STATUSES.find((s) => s === asked);
  return status ? { status } : null;
}

/** What the page sends every card. */
const ASKED = ["dateRange", "from", "to", "timeZone", "userId", "hazardType", "status"];

/**
 * The hazard and status a request asks for. Null for a status there isn't, for
 * any filter given twice or left blank, or for a name that isn't one: only the
 * first would be read, or none, and the answer would be for reports nobody
 * asked about. `also` names what this one card takes besides.
 */
export function askedFilters(
  params: URLSearchParams,
  also: string[] = [],
): { hazardType: string | null; status: Prisma.ReportWhereInput } | null {
  const names = [...params.keys()];
  const status = statusFilter(params.get("status"));
  if (!status || new Set(names).size < names.length) return null;
  if (names.some((name) => !ASKED.includes(name) && !also.includes(name))) return null;
  if ([...params.values()].some((value) => value.trim() === "")) return null;
  return { hazardType: params.get("hazardType"), status };
}

/**
 * A whole number a request asks for, held to `most`. Null for one that isn't
 * whole or isn't above 0: rounding it would answer for something nobody asked.
 */
export function askedNumber(
  params: URLSearchParams,
  name: string,
  { otherwise, most }: { otherwise: number; most: number },
): number | null {
  const asked = params.get(name);
  if (asked === null) return otherwise;
  return /^\d+$/.test(asked) && Number(asked) > 0 ? Math.min(most, Number(asked)) : null;
}

/** The moment a request says the page was read at, or this one. Null for one that isn't a moment. */
export function askedNow(params: URLSearchParams): Date | null {
  const asked = params.get("now");
  if (asked === null) return new Date();
  const now = new Date(asked);
  return /^\d{4}-\d{2}-\d{2}T[\d:.]+Z$/.test(asked) && !Number.isNaN(now.getTime()) ? now : null;
}

/** How to work out whose reports, as the database stands in one read. */
export type Whose = (db: Prisma.TransactionClient) => Promise<Prisma.ReportWhereInput>;

/**
 * What a person's reports stood at: which there are, and when each of them, its
 * estimates and its client last changed. The newest change alone isn't enough: a
 * save that began earlier and finished later carries the older time. No amount
 * is in it, so a reader who may not see prices can be given it.
 */
async function stateOf(own: Whose): Promise<string> {
  const rows = await everyRow(own, null, (page, db, where) =>
    db.report.findMany({
      where,
      ...page,
      select: {
        id: true,
        hazardType: true,
        updatedAt: true,
        estimates: { select: { id: true, updatedAt: true }, orderBy: { id: "asc" } },
        client: { select: { id: true, updatedAt: true } },
        user: { select: { organization: { select: { country: true } } } },
      },
    }),
  );
  const state = createHash("sha256");
  for (const row of rows) state.update(`${JSON.stringify(row)}\n`);
  return state.digest("hex");
}

/**
 * Reads figures, with a stamp of what they were read from. Each card on the
 * page asks for its own figures, and two cards that carry the same stamp were
 * read from the same reports. If something changed during the read, the figures
 * can't be placed before or after it, so their stamp matches no other.
 */
export async function readAsOf<T>(
  own: Whose,
  read: () => Promise<T>,
): Promise<{ read: T; asOf: string }> {
  const before = await stateOf(own);
  const result = await read();
  const after = await stateOf(own);
  return { read: result, asOf: before === after ? before : randomUUID() };
}

/** Everything the page's figures and the export are made from. */
const FIGURES = {
  id: true,
  title: true,
  createdAt: true,
  updatedAt: true,
  completionDate: true,
  lastEditedAt: true,
  totalCost: true,
  propertyAddress: true,
  propertyPostcode: true,
  user: { select: { organization: { select: { country: true } } } },
  hazardType: true,
  insuranceType: true,
  clientId: true,
  clientName: true,
  status: true,
  estimates: {
    take: 1,
    orderBy: { createdAt: "desc" },
    select: { totalIncGST: true },
  },
  client: { select: { name: true, company: true } },
} satisfies Prisma.ReportSelect;

/**
 * The reports of a period and of the one before it, and a version that stands
 * for all of them as they were read. The page hands it back with an export, so
 * a file never quietly differs from the figures it was asked for beside.
 */
export async function figuresFor(
  whose: Whose,
  { hazardType, status }: { hazardType?: string | null; status: Prisma.ReportWhereInput },
  period: ReportPeriod,
) {
  const between = (createdAt: Prisma.DateTimeFilter) =>
    everyRow(whose, hazardType, (page, db, own) =>
      db.report.findMany({ where: { ...own, createdAt, ...status }, ...page, select: FIGURES }),
    );
  const [reports, previous] = await Promise.all([
    between({ gte: period.start, lte: period.end }),
    between({ gte: period.previousStart, lt: period.start }),
  ]);
  const version = createHash("sha256");
  for (const report of [...reports, null, ...previous]) {
    // A save that changes nothing shown isn't a change to the figures.
    const shown = report && {
      ...report,
      updatedAt: reportCompletedAt(report),
      lastEditedAt: null,
    };
    version.update(`${JSON.stringify(shown)}\n`);
  }
  return { reports, previous, version: version.digest("hex") };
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
  db: Pick<Prisma.TransactionClient, "user"> = prisma,
): Promise<Target> {
  if (!memberId || memberId === callerId) return { ok: true, userId: callerId };
  const refuse = (message: string): Target => ({ ok: false, code: "FORBIDDEN", status: 403, message });

  const caller = await db.user.findUnique({
    where: { id: callerId },
    select: { organizationId: true, role: true },
  });
  if (caller?.role !== "ADMIN" && caller?.role !== "MANAGER") {
    return refuse("Only Admins and Managers can view other team members' analytics");
  }
  if (!caller.organizationId) {
    return { ok: false, code: "VALIDATION", status: 400, message: "You are not part of an organization" };
  }
  const member = await db.user.findUnique({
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

/** A request for a team member the caller may not choose, or may no longer. */
export class TargetRefused extends Error {
  constructor(readonly target: Extract<Target, { ok: false }>) {
    super(target.message);
  }
}

/**
 * The reports `analyticsTarget` allows, checked in the read itself. Someone who
 * moves to another business between the check and the read is refused, not
 * looked for there. The demo job every new account is given is not work.
 */
export function targetReports(callerId: string, memberId: string | null | undefined): Whose {
  return async (db) => {
    const target = await analyticsTarget(callerId, memberId, db);
    if (!target.ok) throw new TargetRefused(target);
    return { ...(await ownRecords(target.userId, db)), isSample: false };
  };
}
