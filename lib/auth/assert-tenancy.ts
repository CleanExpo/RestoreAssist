/**
 * Tenancy assertion helpers — RA-1709 / P0-5.
 *
 * The senior-board audit flagged 3 download-style routes as needing
 * an explicit ownership check. On inspection all 3 already enforced
 * tenancy correctly:
 *
 *   - app/api/portal/reports/[id]/download    → scoped by clientId on Report
 *   - app/api/inspections/[id]/media           → scoped by Inspection.userId
 *                                                  OR active Workspace member
 *   - app/api/inspections/[id]/sketches/pdf    → scoped by Inspection.userId
 *
 * This module codifies the pattern so future routes have a single
 * import to use rather than re-deriving the where-clause shape. Each
 * helper returns a typed `{ ok, ... }` discriminated union — never
 * throws. Callers handle the error path explicitly so the route can
 * return the right HTTP status.
 *
 * The companion test file stress-tests the helpers across role
 * combinations to lock down the contract — that's the regression-
 * protection P0-5 ticketed for.
 */

import { prisma } from "@/lib/prisma";
import { isDemoInspectionId } from "@/lib/inspections/demo-inspection";
import {
  getMembershipStart,
  getResourceTenantOwner,
  resourceBillsToCaller,
} from "@/lib/organization-credits";
import type { Prisma } from "@prisma/client";

export type TenancyResult<T> =
  | { ok: true; data: T }
  | { ok: false; status: 401 | 403 | 404; reason: string };

export interface SessionLike {
  user?: {
    id?: string | null;
    role?: string | null;
  } | null;
}

/**
 * How wide the caller's reach is.
 *
 *   self      only records they own, or whose workspace they are an active
 *             member of
 *   org       the above, plus records owned by anyone in their organisation
 *
 * There is no wider kind, RestoreAssist staff included (RA-9330). A customer's
 * jobs, clients, invoices and reports belong to that customer, so the ordinary
 * screens and routes answer staff exactly as they answer any other ADMIN: with
 * their own organisation. Do not add an every-business kind here
 * (staff-reach.guard.test.ts).
 */
export type TenantScope =
  | { kind: "self"; leftWindow?: MembershipWindow }
  | {
      kind: "org";
      organizationId: string;
      leftWindow?: MembershipWindow;
      removedMembers: RemovedMember[];
    };

/**
 * The interval a person belonged to an organisation: from the invite they
 * accepted to the day they were removed. A record created inside it belongs to
 * the business; one created before joining or after leaving belongs to the
 * person. Same rule as `getResourceTenant` (lib/organization-credits).
 */
export interface MembershipWindow {
  from: Date;
  until: Date;
}

export interface RemovedMember extends MembershipWindow {
  userId: string;
}

/** Bounds the removed-member clauses a single filter can carry. */
const MAX_REMOVED_MEMBERS = 50;

/**
 * RestoreAssist staff, allowlisted by stable `User.id` in server
 * configuration. It opens staff surfaces (support tickets, platform health);
 * it never widens the tenancy checks in this file (RA-9330).
 *
 * `role: "ADMIN"` is granted to every firm that self-registers
 * (`app/api/auth/register/route.ts`), so it means "owner of this tenant" and
 * has never meant "RestoreAssist staff". Treating it as the latter let one
 * customer read another customer's inspections by id across ~100 routes.
 *
 * This is the rule `verifyStorePublishingOperator` already applies to a
 * different platform-owned resource, in its own words: "tenant ADMIN is not
 * sufficient authority. Operators must be explicitly allowlisted by stable
 * User.id in server configuration. Missing or empty configuration deliberately
 * fails closed."
 *
 * Both forms return a promise, so the rule can come to depend on the database.
 * Always `await` them: a promise is truthy and would let everyone in
 * (support-gate-awaited.guard.test.ts).
 */
export async function isPlatformSupportOperator(userId: string): Promise<boolean> {
  const allowlist = platformSupportAllowlist();
  if (allowlist.includes(userId)) return true;
  // Local dev only: empty allowlist + explicit opt-in lets Margot/Mission Control
  // work for DB-verified ADMIN without hand-editing ids on every machine.
  if (
    process.env.NODE_ENV === "development" &&
    process.env.PLATFORM_SUPPORT_DEV_OPEN === "true" &&
    allowlist.length === 0
  ) {
    return true;
  }
  return false;
}

function platformSupportAllowlist(): string[] {
  return (process.env.PLATFORM_SUPPORT_USER_IDS ?? "")
    .split(",")
    .map((value) => value.trim())
    .filter(Boolean);
}

/**
 * Strict form of `isPlatformSupportOperator`: membership of
 * PLATFORM_SUPPORT_USER_IDS only, with NO development fallback. An unset or
 * empty allowlist refuses everyone in every environment, including
 * NODE_ENV=development with PLATFORM_SUPPORT_DEV_OPEN=true.
 *
 * Used where the dev fallback would otherwise show staff pages and nav to any
 * business owner on a reachable development deployment: the staff page gate
 * (`requirePlatformSupportPage`) and the dashboard nav flag.
 */
export async function isAllowlistedPlatformSupportOperator(
  userId: string,
): Promise<boolean> {
  return platformSupportAllowlist().includes(userId);
}

/**
 * Whether the caller is about to read a record or change one.
 *
 * RA-7582 / D-023. These are deliberately not the same reach. Everyone in a
 * business needs to SEE the business's jobs — that is what makes it a team
 * product, and scoping reads to the creator is what left an invited technician
 * staring at an empty dashboard. Changing another person's record is a
 * different question, and it stays where it was: the owner, an active member
 * of the record's workspace, or a tenant ADMIN within their own organisation.
 *
 * `write` is the default precisely so that adding an argument is the only way
 * to widen anything. Around forty mutating routes gate on
 * `assertInspectionTenancy`; a default of `read` would have handed every
 * technician DELETE over their organisation's inspections, sketches and
 * evidence as a side effect of fixing a list query.
 */
export type ScopeIntent = "read" | "read-financial" | "write";

/**
 * Resolve the caller's reach from the DATABASE, never from the session claim
 * alone — the JWT carries a role for up to 90 days and a demotion does not
 * rewrite it.
 */
async function resolveTenantScope(
  session: SessionLike | null | undefined,
  intent: ScopeIntent = "write",
  /** The caller's own transaction: then everything is read again, as it is now. */
  tx?: Prisma.TransactionClient,
): Promise<TenantScope> {
  const sessionUserId = session?.user?.id;
  if (!sessionUserId) return { kind: "self" };

  const user = await (tx ?? prisma).user.findUnique({
    where: { id: sessionUserId },
    select: {
      role: true,
      organizationId: true,
      email: true,
      organizationLeftAt: true,
      organizationLeftId: true,
    },
  });
  if (!user) return { kind: "self" };

  // WP-04. A removed member keeps `{ userId }` reach over everything they
  // made, which includes the business's work. Take back what was made while
  // they belonged. An unproven window (no surviving invite) fails closed on
  // both sides: the ex-employee loses everything made before they left, and
  // the owner's side drops the same records, so nobody reaches them by guess.
  const leftWindow = await ownLeftWindow(sessionUserId, user, tx);

  // Writing beyond your own records remains an ADMIN privilege. Reading a JOB
  // does not: a MANAGER or USER is a colleague, and the invite flow never
  // assigns ADMIN (app/api/invites/[token]/route.ts:43).
  if (intent === "write" && user.role !== "ADMIN") {
    return { kind: "self", leftWindow };
  }

  // Money is not a job. `/api/invoices` returns the firm's whole receivables
  // ledger — line-item pricing, `xeroAccountCode`, and Stripe payment-intent
  // and charge identifiers — and `/api/clients` returns per-client revenue
  // alongside customer contact details. Neither is what RA-7582 reported, so
  // the organisation widening for those two stops at MANAGER.
  //
  // Tested as a capability the role HAS, never as `role !== "USER"`: the
  // negative form silently hands the ledger to whatever role is added next,
  // and nobody reviews the day a role is added.
  if (
    intent === "read-financial" &&
    user.role !== "MANAGER" &&
    user.role !== "ADMIN"
  ) {
    return { kind: "self", leftWindow };
  }

  // A null organisation must never match another null organisation, or every
  // solo operator would share one tenant. Proved as a non-empty string rather
  // than by truthiness, because an `undefined` that reaches a Prisma filter is
  // DROPPED from the query -- turning `{ user: { organizationId } }` into
  // `{ user: {} }`, which matches every row on the platform.
  const organizationId = user.organizationId;
  if (typeof organizationId !== "string" || organizationId.length === 0) {
    return { kind: "self", leftWindow };
  }
  return {
    kind: "org",
    organizationId,
    leftWindow,
    removedMembers: await (tx
      ? loadRemovedMembers(organizationId, tx)
      : removedMembersOf(organizationId)),
  };
}

/**
 * Did the caller make this record, and is it still theirs? Not once they have
 * left the business they made it for.
 */
async function isStillTheirs(
  userId: string,
  record: { userId: string; createdAt: Date },
  db: Prisma.TransactionClient = prisma,
): Promise<boolean> {
  if (record.userId !== userId) return false;
  const user = await db.user.findUnique({
    where: { id: userId },
    select: { email: true, organizationLeftAt: true, organizationLeftId: true },
  });
  const left = user ? await ownLeftWindow(userId, user, db) : undefined;
  return !left || record.createdAt < left.from || record.createdAt >= left.until;
}

/** The window a removed member spent in the business they left, if any. */
export async function ownLeftWindow(
  userId: string,
  user: {
    email: string;
    organizationLeftAt: Date | null;
    organizationLeftId: string | null;
  },
  db: Prisma.TransactionClient = prisma,
): Promise<MembershipWindow | undefined> {
  if (!user.organizationLeftAt || !user.organizationLeftId) return undefined;
  const from = await getMembershipStart(
    userId,
    user.email,
    user.organizationLeftId,
    db,
  );
  // No provable start: treat the whole history before the leave as the
  // organisation's, never as theirs (same stance as getResourceTenant).
  return { from: from ?? new Date(0), until: user.organizationLeftAt };
}

/** Which of a person's own clients may be matched to a new job or report. */
export interface ClientMatchScope {
  /** Clients made in this time stay with a business they have since left. */
  leftWindow?: MembershipWindow;
  /** Their only workspace. With several, a job can't say which one it is for. */
  workspaceId: string | null;
}

export async function resolveClientMatchScope(userId: string): Promise<ClientMatchScope> {
  const [user, memberships] = await Promise.all([
    prisma.user.findUnique({
      where: { id: userId },
      select: { email: true, organizationLeftAt: true, organizationLeftId: true },
    }),
    prisma.workspaceMember.findMany({
      where: { userId, status: "ACTIVE" },
      select: { workspaceId: true },
      take: 2,
    }),
  ]);
  return {
    leftWindow: user ? await ownLeftWindow(userId, user) : undefined,
    workspaceId: memberships.length === 1 ? memberships[0].workspaceId : null,
  };
}

const REMOVED_MEMBERS_TTL_MS = 30_000;
const removedMembersCache = new Map<
  string,
  { at: number; value: Promise<RemovedMember[]> }
>();

/**
 * People removed from the organisation, with the window their work belongs to
 * it. Cached for a few seconds per organisation: every tenancy check resolves
 * this, and each member costs invite lookups. A removal reaches the owner's
 * view within the TTL; the removed member's own loss of access is not cached.
 */
function removedMembersOf(organizationId: string): Promise<RemovedMember[]> {
  const hit = removedMembersCache.get(organizationId);
  if (hit && Date.now() - hit.at < REMOVED_MEMBERS_TTL_MS) return hit.value;
  const value = loadRemovedMembers(organizationId).catch((err) => {
    removedMembersCache.delete(organizationId);
    throw err;
  });
  removedMembersCache.set(organizationId, { at: Date.now(), value });
  return value;
}

/**
 * The reports a business's own people made for it: everyone in it now, and
 * those who have left, for the time they belonged. A colleague's personal
 * workspace, which the reach includes, isn't the business's work.
 *
 * `leftOut` is how many people have left with claims it can't include: those
 * whose start isn't known, and any past the most recent few. It reads through
 * the transaction the page reads the work in, and so does the reach: someone
 * removed meanwhile would otherwise be in neither list.
 */
export async function businessWork(
  organizationId: string,
  db: Prisma.TransactionClient,
): Promise<{ reports: Prisma.ReportWhereInput; leftOut: number }> {
  const included = await loadRemovedMembers(organizationId, db);
  const others = await db.user.findMany({
    where: {
      organizationLeftId: organizationId,
      organizationLeftAt: { not: null },
      id: { notIn: included.map((m) => m.userId) },
      // Someone who came back is in the organisation, and so is their work.
      OR: [{ organizationId: null }, { organizationId: { not: organizationId } }],
    },
    select: { id: true, organizationLeftAt: true },
  });
  const claimsLeftOut = others.length
    ? await db.report.groupBy({
        by: ["userId"],
        where: {
          claimProgress: { isNot: null },
          // The demo job they were given to look at is no claim left out.
          isSample: false,
          OR: others.map((u) => ({ userId: u.id, createdAt: { lt: u.organizationLeftAt ?? undefined } })),
        },
      })
    : [];
  return {
    reports: {
      OR: [
        { user: { organizationId } },
        ...included.map((m) => ({ userId: m.userId, createdAt: { gte: m.from, lt: m.until } })),
      ],
    },
    leftOut: claimsLeftOut.length,
  };
}

async function loadRemovedMembers(
  organizationId: string,
  db: Prisma.TransactionClient = prisma,
): Promise<RemovedMember[]> {
  const left = await db.user.findMany({
    where: { organizationLeftId: organizationId, organizationLeftAt: { not: null } },
    select: { id: true, email: true, organizationLeftAt: true },
    orderBy: { organizationLeftAt: "desc" },
    take: MAX_REMOVED_MEMBERS,
  });
  if (left.length === MAX_REMOVED_MEMBERS) {
    console.warn("[tenancy.removed_members_truncated]", { organizationId });
  }
  const windows = await Promise.all(
    left.map(async (u) => {
      const from = await getMembershipStart(
        u.id,
        u.email,
        organizationId,
        db,
      );
      // Unproven start: leave the work unreachable by the organisation too.
      return from && u.organizationLeftAt && from < u.organizationLeftAt
        ? { userId: u.id, from, until: u.organizationLeftAt }
        : null;
    }),
  );
  return windows.filter((w): w is RemovedMember => w !== null);
}

/**
 * The ownership clauses a caller of this scope may read or write through.
 * Never empty: the narrowest form still requires direct ownership.
 */
function ownershipClauses(
  userId: string,
  scope: TenantScope,
): NonNullable<Prisma.InspectionWhereInput["OR"]> {
  const clauses: NonNullable<Prisma.InspectionWhereInput["OR"]> = [
    scope.leftWindow
      ? {
          userId,
          NOT: {
            createdAt: { gte: scope.leftWindow.from, lt: scope.leftWindow.until },
          },
        }
      : { userId },
    { workspace: { members: { some: { userId, status: "ACTIVE" } } } },
  ];
  if (scope.kind === "org") {
    // Belt and braces for the undefined-drop described in resolveTenantScope.
    // A comment cannot fail CI; this can. If an org scope ever reaches here
    // without a real id, refuse to build a filter at all rather than build one
    // that matches the whole platform.
    if (
      typeof scope.organizationId !== "string" ||
      scope.organizationId.length === 0
    ) {
      throw new Error(
        "tenancy: org scope requires a non-empty organizationId",
      );
    }
    clauses.push({ user: { organizationId: scope.organizationId } });
    // WP-04: work a removed member made while they belonged stays with the
    // organisation, even though their own organisationId is now null.
    for (const m of scope.removedMembers) {
      clauses.push({
        userId: m.userId,
        createdAt: { gte: m.from, lt: m.until },
      });
    }
  }
  return clauses;
}

/**
 * Assert that the session user owns (or is admin over) the given Report
 * and return a narrow projection. 401 when no session, 404 otherwise
 * (unify "not yours" and "doesn't exist" so attackers cannot enumerate
 * IDs across tenants).
 */
/**
 * Who may create the job linked to someone else's report: an ADMIN or a
 * MANAGER of the report creator's organisation (founder decision 02/10/2026,
 * RA-7869). Only report-linked job creation uses this. Every other report write keeps `assertReportTenancy`,
 * where reaching beyond your own records stays ADMIN-only.
 */
const REPORT_LINK_ROLES: readonly string[] = ["ADMIN", "MANAGER"];

const LINKABLE_REPORT = {
  id: true,
  userId: true,
  createdAt: true,
  user: {
    select: { organizationId: true, email: true, organizationLeftAt: true, organizationLeftId: true },
  },
} satisfies Prisma.ReportSelect;
type LinkableReport = Prisma.ReportGetPayload<{ select: typeof LINKABLE_REPORT }>;

async function canLinkColleagueReport(
  role: string,
  organizationId: string | null,
  report: LinkableReport,
  db: Prisma.TransactionClient = prisma,
): Promise<boolean> {
  if (!REPORT_LINK_ROLES.includes(role)) return false;
  // Compared against a non-null organisationId, so two org-less accounts
  // never match each other.
  if (
    typeof organizationId !== "string" ||
    organizationId.length === 0 ||
    report.user?.organizationId !== organizationId
  ) {
    return false;
  }
  // What the creator made for a business they have left stays with that one.
  if (report.user.organizationLeftId === organizationId) return true;
  const left = await ownLeftWindow(report.userId, report.user, db);
  return !left || report.createdAt < left.from || report.createdAt >= left.until;
}

/**
 * Report-link reach before the write: the report's creator, or a caller
 * `canLinkColleagueReport` allows. Unreachable reports answer 404, so a
 * refusal never reveals that the report exists.
 */
export async function assertReportLinkable(
  session: SessionLike | null,
  reportId: string,
): Promise<TenancyResult<{ id: string; userId: string }>> {
  if (!session?.user?.id) {
    return { ok: false, status: 401, reason: "Unauthorized" };
  }
  const userId = session.user.id;
  const [actor, report] = await Promise.all([
    prisma.user.findUnique({
      where: { id: userId },
      select: { role: true, organizationId: true },
    }),
    prisma.report.findUnique({
      where: { id: reportId },
      select: LINKABLE_REPORT,
    }),
  ]);
  if (!report) return { ok: false, status: 404, reason: "Report not found" };
  const reachable =
    (await isStillTheirs(userId, report)) ||
    (actor !== null &&
      (await canLinkColleagueReport(
        String(actor.role),
        actor.organizationId,
        report,
      )));
  if (!reachable) return { ok: false, status: 404, reason: "Report not found" };
  return { ok: true, data: { id: report.id, userId: report.userId } };
}

/**
 * Report-link reach, re-decided INSIDE the caller's write transaction.
 *
 * `assertReportLinkable` reads the caller's role before the transaction opens,
 * so a demotion or organisation removal committed in between was not seen by
 * the write (review of 62c97497, P1). This takes the caller's User row
 * `FOR SHARE`, which blocks a concurrent role or organisation change until
 * this transaction commits, then applies the same rule.
 */
export async function reportLinkableInTx(
  tx: Prisma.TransactionClient,
  userId: string,
  reportId: string,
): Promise<boolean> {
  const actor = await tx.$queryRaw<
    { role: string; organizationId: string | null }[]
  >`SELECT "role"::text AS "role", "organizationId" FROM "User" WHERE "id" = ${userId} FOR SHARE`;
  const report = await tx.report.findUnique({
    where: { id: reportId },
    select: LINKABLE_REPORT,
  });
  if (actor.length !== 1 || !report) return false;
  if (await isStillTheirs(userId, report, tx)) return true;
  const { role, organizationId } = actor[0];
  return await canLinkColleagueReport(role, organizationId, report, tx);
}

export async function assertReportTenancy(
  session: SessionLike | null,
  reportId: string,
): Promise<TenancyResult<{ id: string; userId: string }>> {
  if (!session?.user?.id) {
    return { ok: false, status: 401, reason: "Unauthorized" };
  }
  const userId = session.user.id;
  const scope = await resolveTenantScope(session);

  const report = await prisma.report.findUnique({
    where: { id: reportId },
    select: {
      id: true,
      userId: true,
      createdAt: true,
      user: { select: { organizationId: true } },
    },
  });
  if (!report) {
    return { ok: false, status: 404, reason: "Report not found" };
  }

  const madeDuring = (w: MembershipWindow) =>
    report.createdAt >= w.from && report.createdAt < w.until;
  const reachable =
    // WP-04: a report made for a business the caller has since left is not theirs.
    (report.userId === userId &&
      !(scope.leftWindow && madeDuring(scope.leftWindow))) ||
    (scope.kind === "org" &&
      // Compared against a non-null organisationId from the scope, so two
      // org-less accounts never match each other.
      (report.user?.organizationId === scope.organizationId ||
        scope.removedMembers.some(
          (m) => m.userId === report.userId && madeDuring(m),
        )));

  if (!reachable) {
    return { ok: false, status: 404, reason: "Report not found" };
  }
  return { ok: true, data: { id: report.id, userId: report.userId } };
}

/**
 * Assert the session user owns (via direct ownership OR active workspace
 * membership) the given Inspection. Mirrors the pattern in
 * `app/api/inspections/[id]/media/route.ts`.
 *
 * A tenant ADMIN does NOT bypass this: `role: "ADMIN"` is granted to every firm
 * that self-registers, so it widens reach only as far as the caller's own
 * organisation. RestoreAssist staff are held to theirs too (RA-9330).
 */
export async function assertInspectionTenancy(
  session: SessionLike | null,
  inspectionId: string,
): Promise<
  TenancyResult<{ id: string; userId: string; workspaceId: string | null }>
> {
  if (!session?.user?.id) {
    return { ok: false, status: 401, reason: "Unauthorized" };
  }
  const userId = session.user.id;
  const scope = await resolveTenantScope(session);

  // Tenant ADMIN and staff included: own it, be an active member of its
  // workspace, or share an organisation with its owner.
  const insp = await prisma.inspection.findFirst({
    where: {
      id: inspectionId,
      OR: ownershipClauses(userId, scope),
    },
    select: { id: true, userId: true, workspaceId: true },
  });
  if (!insp) {
    return { ok: false, status: 404, reason: "Inspection not found" };
  }
  return { ok: true, data: insp };
}

/**
 * `assertInspectionTenancy` decided again INSIDE the caller's write
 * transaction, once whatever it waited for is over. The caller's User and
 * workspace rows are held until it commits, as in `reportLinkableInTx`.
 */
export async function inspectionReachableInTx(
  tx: Prisma.TransactionClient,
  userId: string,
  inspectionId: string,
): Promise<boolean> {
  await tx.$queryRaw`SELECT "id" FROM "User" WHERE "id" = ${userId} FOR SHARE`;
  await tx.$queryRaw`SELECT "id" FROM "WorkspaceMember" WHERE "userId" = ${userId} ORDER BY "id" FOR SHARE`;
  const scope = await resolveTenantScope({ user: { id: userId } }, "write", tx);
  const inspection = await tx.inspection.findFirst({
    where: { id: inspectionId, OR: ownershipClauses(userId, scope) },
    select: { id: true },
  });
  return inspection !== null;
}

/**
 * Read-only sibling of `assertInspectionTenancy`, for a GET that opens one
 * inspection by id.
 *
 * RA-7582 / D-023. `assertInspectionTenancy` keeps the narrower WRITE scope on
 * purpose: it is the authorisation gate on around forty mutating handlers, so
 * widening it would have handed every technician DELETE over their
 * organisation's inspections, sketches and evidence as a side effect of fixing
 * a list query. This function exists so a genuinely read-only caller can opt
 * in to the wider reach one call site at a time.
 *
 * Never call this from a handler that mutates.
 */
export async function assertInspectionReadable(
  session: SessionLike | null,
  inspectionId: string,
): Promise<
  TenancyResult<{ id: string; userId: string; workspaceId: string | null }>
> {
  if (!session?.user?.id) {
    return { ok: false, status: 401, reason: "Unauthorized" };
  }
  // Static demo job — not in Prisma; any signed-in user may read nested routes.
  if (isDemoInspectionId(inspectionId)) {
    return {
      ok: true,
      data: {
        id: inspectionId,
        userId: session.user.id,
        workspaceId: null,
      },
    };
  }
  const reach = await resolveReach(session, "read");
  if (!reach.ok) return reach;

  const insp = await prisma.inspection.findFirst({
    where: { id: inspectionId, ...(reach.data as Prisma.InspectionWhereInput) },
    select: { id: true, userId: true, workspaceId: true },
  });
  // 404 rather than 403, so a tenant cannot enumerate inspection ids.
  if (!insp) {
    return { ok: false, status: 404, reason: "Inspection not found" };
  }
  return { ok: true, data: insp };
}

/**
 * Gate for ADDING new field evidence (a moisture reading, a photo) to an
 * inspection: the same reach as `assertInspectionReadable`.
 *
 * RA-7755 (prelaunch audit J-01). An invited technician joins the
 * organisation but no workspace, and no create path writes
 * `Inspection.workspaceId`, so under `assertInspectionTenancy` only the job's
 * creator and a tenant ADMIN could record anything. Every save from the field
 * returned 404. Capturing evidence on a colleague's job is the technician's
 * whole job, so it takes the organisation reach a read already has.
 *
 * Deliberately narrow: only for handlers that CREATE rows and never update or
 * delete an existing one. Editing or deleting a colleague's record stays on
 * `assertInspectionTenancy`.
 */
export async function assertInspectionCapturable(
  session: SessionLike | null,
  inspectionId: string,
): Promise<
  TenancyResult<{ id: string; userId: string; workspaceId: string | null }>
> {
  return assertInspectionReadable(session, inspectionId);
}

/**
 * The inspection filter for everything the session user can reach, for a
 * lookup that does not start from a known id (a list, or a search by
 * inspection number). Same rules as `assertInspectionTenancy`. Never `{}`.
 */
export async function resolveInspectionReach(
  session: SessionLike | null,
): Promise<TenancyResult<Prisma.InspectionWhereInput>> {
  return resolveReach(session, "read") as Promise<
    TenancyResult<Prisma.InspectionWhereInput>
  >;
}

/**
 * The same reach, for `Client`, `Invoice` and `Report`.
 *
 * All four models carry the identical ownership surface — a `userId` scalar, a
 * nullable `workspace` relation, and a `user` relation through which the
 * owner's organisation is reachable — so one clause builder serves them all
 * and there is exactly one place to change the rule.
 *
 * **Merge the returned filter with `AND`, never by assigning `OR`.** Every one
 * of these list handlers builds its text search as `where.OR = [...]`, which
 * overwrites rather than extends. A tenancy filter shaped as a bare `OR` is
 * therefore erased the moment somebody types in the search box, and the
 * endpoint answers with every tenant's matching rows. That is a worse defect
 * than the one this function exists to fix, so the helpers below return the
 * clause list and the callers wrap it.
 */
async function resolveReach(
  session: SessionLike | null,
  intent: ScopeIntent,
  tx?: Prisma.TransactionClient,
): Promise<TenancyResult<object>> {
  if (!session?.user?.id) {
    return { ok: false, status: 401, reason: "Unauthorized" };
  }
  const scope = await resolveTenantScope(session, intent, tx);
  // Returned pre-wrapped in `AND`. A caller who later writes
  // `where.OR = [...]` for a search box then cannot erase the tenancy filter,
  // because it does not live on `OR`. The merge rule stops being something a
  // reviewer has to remember.
  return {
    ok: true,
    data: { AND: [{ OR: ownershipClauses(session.user.id, scope) }] },
  };
}

/**
 * Reach for a total on a dashboard: the same rules as `resolveReach`. Pass
 * `read` for jobs and reports, `read-financial` for money. Given a transaction,
 * it answers for the people that transaction sees.
 */
export async function resolveTotalsReach<T extends object>(
  session: SessionLike | null,
  intent: "read" | "read-financial",
  tx?: Prisma.TransactionClient,
): Promise<TenancyResult<T>> {
  return resolveReach(session, intent, tx) as Promise<TenancyResult<T>>;
}

/**
 * The inspection filter for a caller who is about to WRITE through it, for a
 * lookup that does not start from a known id.
 *
 * Same shape as `resolveInspectionReach`, narrower scope: the organisation
 * widening still requires ADMIN. Used where a list-style filter decides what a
 * caller may file against rather than merely see - notably the inbound
 * messaging channel, where a technician texting a job number is creating a
 * record, not reading one.
 */
export async function resolveInspectionWriteReach(
  session: SessionLike | null,
): Promise<TenancyResult<Prisma.InspectionWhereInput>> {
  return resolveReach(session, "write") as Promise<
    TenancyResult<Prisma.InspectionWhereInput>
  >;
}

export async function resolveClientReach(
  session: SessionLike | null,
): Promise<TenancyResult<Prisma.ClientWhereInput>> {
  return resolveReach(session, "read-financial") as Promise<
    TenancyResult<Prisma.ClientWhereInput>
  >;
}

/**
 * RA-8011: a lead reach. `platform` says whether it spans every business. Since
 * RA-9330 no reach does, so it is always false; the lead services still read it
 * for their operator log line, and RA-9330's follow-up removes both.
 */
export type LeadReach =
  | {
      ok: true;
      data: Prisma.LeadWhereInput & { client: Prisma.ClientWhereInput };
      platform: boolean;
    }
  | { ok: false; status: 401 | 403 | 404; reason: string };

/** RA-8011 A3: whether a lead reach is a cross-tenant one. */
export function isPlatformReach(reach: LeadReach): boolean {
  return reach.ok && reach.platform;
}

/**
 * RA-8011: the leads a caller may read. A lead has no owner column; it is
 * reached through its client, so this is the client reach passed through
 * unchanged under `client`. Same scope as clients: the organisation widening
 * stops at MANAGER, and a technician reads only their own clients' leads.
 */
export async function resolveLeadReach(
  session: SessionLike | null,
): Promise<LeadReach> {
  return leadReach(await resolveReach(session, "read-financial"));
}

/**
 * RA-8011: the leads a caller may change. Narrower than reading: the
 * organisation widening needs ADMIN, so a MANAGER moves only leads on their own
 * clients, never a colleague's. Use this, not resolveLeadReach, for every write.
 */
export async function resolveLeadWriteReach(
  session: SessionLike | null,
): Promise<LeadReach> {
  return leadReach(await resolveReach(session, "write"));
}

function leadReach(result: TenancyResult<object>): LeadReach {
  if (!result.ok) return result;
  return {
    ok: true,
    data: { client: result.data as Prisma.ClientWhereInput },
    platform: false,
  };
}

export async function resolveInvoiceReach(
  session: SessionLike | null,
): Promise<TenancyResult<Prisma.InvoiceWhereInput>> {
  return resolveReach(session, "read-financial") as Promise<
    TenancyResult<Prisma.InvoiceWhereInput>
  >;
}

const MAX_CURRENT_MEMBERS = 200;

/** What each current member made since joining. An unproven start is left out. */
async function currentMemberClauses(organizationId: string) {
  const [organization, members] = await Promise.all([
    prisma.organization.findUnique({ where: { id: organizationId }, select: { ownerId: true } }),
    prisma.user.findMany({
      where: { organizationId },
      select: { id: true, email: true },
      orderBy: { id: "asc" },
      take: MAX_CURRENT_MEMBERS,
    }),
  ]);
  if (members.length === MAX_CURRENT_MEMBERS) {
    console.warn("[tenancy.current_members_truncated]", { organizationId });
  }
  const clauses = await Promise.all(
    members.map(async (member) => {
      // The owner never joined by invite: all their work is the organisation's.
      if (member.id === organization?.ownerId) return { userId: member.id };
      const from = await getMembershipStart(member.id, member.email, organizationId);
      return from ? { userId: member.id, createdAt: { gte: from } } : null;
    }),
  );
  return clauses.filter((clause) => clause !== null);
}

/**
 * Invoices whose payments a caller may list and reconcile. Narrower than
 * reading, like every write: their own, and their organisation's only for an
 * ADMIN. Belonging to a job's workspace is not enough to change its money. The
 * list feeds totals, so it never spans tenants. A member's invoices from before
 * they joined are theirs, not the organisation's (same rule as
 * `getResourceTenant`).
 */
export async function resolveInvoiceWriteReach(
  session: SessionLike | null,
): Promise<TenancyResult<Prisma.InvoiceWhereInput>> {
  const userId = session?.user?.id;
  if (!userId) return { ok: false, status: 401, reason: "Unauthorized" };
  const scope = await resolveTenantScope(session, "write");
  const clauses = ownershipClauses(userId, scope).filter(
    (clause) => !("workspace" in clause) && !("user" in clause),
  );
  if (scope.kind === "org") clauses.push(...(await currentMemberClauses(scope.organizationId)));
  return { ok: true, data: { AND: [{ OR: clauses as Prisma.InvoiceWhereInput[] }] } };
}

export async function resolveReportReach(
  session: SessionLike | null,
): Promise<TenancyResult<Prisma.ReportWhereInput>> {
  return resolveReach(session, "read") as Promise<
    TenancyResult<Prisma.ReportWhereInput>
  >;
}

/** A report's money (approval amounts): the organisation widening stops at MANAGER, as for invoices. */
export async function resolveReportFinancialReach(
  session: SessionLike | null,
): Promise<TenancyResult<Prisma.ReportWhereInput>> {
  return resolveReach(session, "read-financial") as Promise<
    TenancyResult<Prisma.ReportWhereInput>
  >;
}

/**
 * RA-8809 — the records the caller still holds as their own: theirs, less any
 * made while they belonged to a business they have since left, plus their
 * active workspaces. The organisation reach is deliberately not part of it.
 */
export async function resolveOwnReach(
  session: SessionLike | null,
): Promise<TenancyResult<object>> {
  const userId = session?.user?.id;
  if (!userId) return { ok: false, status: 401, reason: "Unauthorized" };
  const scope = await resolveTenantScope(session, "read-financial");
  const { leftWindow } = scope;
  return {
    ok: true,
    data: {
      AND: [{ OR: ownershipClauses(userId, { kind: "self", leftWindow }) }],
    },
  };
}

/**
 * An inspection's money (cost estimates and their rates): the organisation
 * widening stops at MANAGER, as for invoices. The job's owner keeps the reach
 * through the `{ userId }` clause, but reach is not enough on its own: a
 * technician (USER in a business) never sees money, even on a job they
 * created. Pair this with `canSeeMoney` from `lib/auth/redact-money.ts`
 * (D-023 amendment RA-8494).
 */
export async function resolveInspectionFinancialReach(
  session: SessionLike | null,
): Promise<TenancyResult<Prisma.InspectionWhereInput>> {
  return resolveReach(session, "read-financial") as Promise<
    TenancyResult<Prisma.InspectionWhereInput>
  >;
}

/** The job a caller may raise, or see, the job invoice for. */
export interface InvoiceableJob {
  /** The account the job, its report, client and estimate belong to. */
  jobOwnerId: string;
  createdAt: Date;
  /** The account a new invoice is owned and numbered under. */
  billingUserId: string;
  /**
   * Null on the caller's own job. On a colleague's job, the account rows the
   * decision was made from, for `invoiceableJobStillHeld` to compare inside
   * the write transaction.
   */
  colleague: { userIds: [string, string]; standing: string } | null;
}

async function readStanding(
  db: Pick<Prisma.TransactionClient, "user">,
  userIds: [string, string],
): Promise<string> {
  const rows = await db.user.findMany({
    where: { id: { in: userIds } },
    select: {
      id: true,
      role: true,
      organizationId: true,
      organizationLeftAt: true,
      organizationLeftId: true,
    },
    orderBy: { id: "asc" },
  });
  return JSON.stringify(rows);
}

/**
 * RA-8066 / RA-8809 — the one rule for acting on a job's money. The caller's
 * own record, unless it belongs to a business they have left; or a colleague's
 * record that is both within their financial reach and belongs to their
 * business (`resourceBillsToCaller`). Anything else is `missing`. This answers
 * reach only: pair it with `assertMoneyViewer`, which keeps technicians away
 * from prices, their own records included.
 */
async function resolveMoneyRecord(
  session: SessionLike,
  callerId: string,
  missing: { ok: false; status: 404; reason: string },
  // The record with this id, further narrowed by `where`.
  find: (where: object) => Promise<{ userId: string; createdAt: Date } | null>,
): Promise<
  TenancyResult<{
    ownerId: string;
    createdAt: Date;
    billingUserId: string;
    colleague: InvoiceableJob["colleague"];
  }>
> {
  const own = await find({ userId: callerId });
  if (own) {
    // Still theirs to price? Work made while they belonged to a business they
    // have since left stays with that business.
    const reach = await resolveOwnReach(session);
    if (!reach.ok) return reach;
    if (!(await find({ AND: [{ userId: callerId }, reach.data] }))) {
      return missing;
    }
    return {
      ok: true,
      data: {
        ownerId: callerId,
        createdAt: own.createdAt,
        billingUserId: callerId,
        colleague: null,
      },
    };
  }

  // Whose record it is, and so which account rows the decision rests on.
  // Nothing about it leaves this function unless the rules below pass.
  const target = await find({});
  if (!target) return missing;
  const userIds: [string, string] = [callerId, target.userId];
  // Read BEFORE deciding, so a change that lands while the rules run differs
  // from this copy when the write transaction compares it.
  const standing = await readStanding(prisma, userIds);

  const reach = await resolveReach(session, "read-financial");
  if (!reach.ok) return reach;
  const record = await find(reach.data);
  if (!record || record.userId !== target.userId) return missing;
  if (!(await resourceBillsToCaller(callerId, record))) return missing;
  const billingUserId = await getResourceTenantOwner(
    record.userId,
    record.createdAt,
  );
  if (!billingUserId) return missing;
  return {
    ok: true,
    data: {
      ownerId: record.userId,
      createdAt: record.createdAt,
      billingUserId,
      colleague: { userIds, standing },
    },
  };
}

/**
 * RA-8066 — whose job invoice the caller may raise or see: their own job,
 * billed under their own account, or a colleague's, billed under that
 * business's owner.
 */
export async function resolveInvoiceableJob(
  session: SessionLike | null,
  inspectionId: string,
): Promise<TenancyResult<InvoiceableJob>> {
  const callerId = session?.user?.id;
  if (!callerId) return { ok: false, status: 401, reason: "Unauthorized" };
  const record = await resolveMoneyRecord(
    session,
    callerId,
    { ok: false, status: 404, reason: "Inspection not found" },
    (where) =>
      prisma.inspection.findFirst({
        where: { AND: [{ id: inspectionId }, where] },
        select: { userId: true, createdAt: true },
      }),
  );
  if (!record.ok) return record;
  const { ownerId, ...job } = record.data;
  return { ok: true, data: { jobOwnerId: ownerId, ...job } };
}

/** The report a caller may price: its scope, estimate and cost approval. */
export interface PriceableReport {
  /** The account the report, its scope, estimate and approvals belong to. */
  reportOwnerId: string;
  /** As on `InvoiceableJob`: null on the caller's own report. */
  colleague: InvoiceableJob["colleague"];
}

/**
 * RA-8809 — whose report the caller may price (founder decision 06/12/2026):
 * their own, or a technician's or other colleague's job of their business when
 * they own or manage it. The same rule as the job invoice.
 */
export async function resolvePriceableReport(
  session: SessionLike | null,
  reportId: string,
): Promise<TenancyResult<PriceableReport>> {
  const callerId = session?.user?.id;
  if (!callerId) return { ok: false, status: 401, reason: "Unauthorized" };
  const record = await resolveMoneyRecord(
    session,
    callerId,
    { ok: false, status: 404, reason: "Report not found" },
    (where) =>
      prisma.report.findFirst({
        where: { AND: [{ id: reportId }, where] },
        select: { userId: true, createdAt: true },
      }),
  );
  if (!record.ok) return record;
  const { ownerId, colleague } = record.data;
  return { ok: true, data: { reportOwnerId: ownerId, colleague } };
}

/**
 * `resolveInvoiceableJob` or `resolvePriceableReport`, re-checked INSIDE the
 * write transaction. Locks both
 * account rows `FOR SHARE`, which blocks a role or organisation change until
 * this transaction commits, and refuses if either changed since the decision.
 */
export async function invoiceableJobStillHeld(
  tx: Prisma.TransactionClient,
  job: Pick<InvoiceableJob, "colleague">,
): Promise<boolean> {
  if (!job.colleague) return true;
  const [first, second] = job.colleague.userIds;
  await tx.$queryRaw`SELECT "id" FROM "User" WHERE "id" IN (${first}, ${second}) ORDER BY "id" FOR SHARE`;
  return (
    (await readStanding(tx, job.colleague.userIds)) === job.colleague.standing
  );
}

/**
 * Roles that may create money records (invoices, credit notes, recurring
 * templates, variation invoices) and spend the business's credits.
 *
 * Tested as a capability the role HAS, never as `role !== "USER"`: the
 * negative form silently hands money to whatever role is added next.
 */
const FINANCIAL_WRITER_ROLES: readonly string[] = ["ADMIN", "MANAGER"];

/**
 * Gate for a handler that creates money records or spends credits. The role is
 * re-read from the DATABASE, never taken from the session claim: the JWT
 * carries a role for up to 90 days and a demotion does not rewrite it.
 * 401 without a session, 403 for any other role or a missing user row.
 */
export async function assertFinancialWriter(
  session: SessionLike | null,
): Promise<TenancyResult<{ id: string; role: string }>> {
  if (!session?.user?.id) {
    return { ok: false, status: 401, reason: "Unauthorized" };
  }
  const user = await prisma.user.findUnique({
    where: { id: session.user.id },
    select: { id: true, role: true },
  });
  if (!user || !FINANCIAL_WRITER_ROLES.includes(String(user.role))) {
    return {
      ok: false,
      status: 403,
      reason: "Only an owner or manager can do this",
    };
  }
  return { ok: true, data: { id: user.id, role: String(user.role) } };
}

/**
 * Whether the caller may link a client, report or estimate named by id in a
 * request body.
 *
 * A body id is chosen by the caller. Storing it unchecked let one business
 * attach another business's client to its own invoice and then read that
 * client's name and email back through the invoice (prelaunch audit D-021).
 * A client needs the reach the caller would need to read it directly. A
 * report or estimate needs the FINANCIAL reach: linking it to an invoice puts
 * its money behind that invoice, so the organisation widening stops at
 * MANAGER (D-023 / RA-7771). An estimate has no workspace relation of its
 * own; it is reached through its report.
 */
export async function canLinkRecord(
  session: SessionLike | null,
  kind: "client" | "report" | "estimate",
  id: unknown,
): Promise<boolean> {
  if (typeof id !== "string" || id.length === 0) return false;
  if (kind === "client") {
    const reach = await resolveClientReach(session);
    if (!reach.ok) return false;
    const row = await prisma.client.findFirst({
      where: { AND: [{ id }, reach.data] },
      select: { id: true },
    });
    return row !== null;
  }
  const reach = await resolveReportFinancialReach(session);
  if (!reach.ok) return false;
  if (kind === "report") {
    const row = await prisma.report.findFirst({
      where: { AND: [{ id }, reach.data] },
      select: { id: true },
    });
    return row !== null;
  }
  const row = await prisma.estimate.findFirst({
    where: { id, report: reach.data },
    select: { id: true },
  });
  return row !== null;
}

/**
 * RA-6800: resolve ownership-scoped `where` fragments for WRITING to an
 * inspection or its child records. Verifies access using the same model as
 * `assertInspectionTenancy` (direct owner OR active workspace member, widened
 * to the caller's organisation for a tenant ADMIN), then returns reusable
 * scopes so mutations re-assert ownership atomically at write time — closing
 * the TOCTOU gap between the access check and the write.
 *
 *   - `inspectionWhere`     → for `inspection.update` / `delete` (unique where).
 *   - `inspectionManyWhere` → for `inspection.updateMany` (merge extra
 *                             conditions, e.g. a status CAS guard).
 *   - `childInspectionFilter` → relation filter for child-record writes, used
 *                             as `{ inspection: childInspectionFilter }`.
 *                             Always a real filter, for every caller.
 *
 * Returns 401/404 (never 403) on failure so callers map directly to a response
 * and tenants cannot enumerate inspection IDs.
 */
export async function resolveInspectionWrite(
  session: SessionLike | null,
  inspectionId: string,
): Promise<
  TenancyResult<{
    inspectionWhere: Prisma.InspectionWhereUniqueInput;
    inspectionManyWhere: Prisma.InspectionWhereInput;
    childInspectionFilter: Prisma.InspectionWhereInput;
  }>
> {
  if (!session?.user?.id) {
    return { ok: false, status: 401, reason: "Unauthorized" };
  }
  const userId = session.user.id;
  const scope = await resolveTenantScope(session);

  // Tenant ADMIN and staff included. The same clauses are returned to the
  // caller as the write filter, so the mutation re-asserts ownership itself
  // rather than trusting this read.
  const ownerOr: Prisma.InspectionWhereInput["OR"] = ownershipClauses(
    userId,
    scope,
  );
  const insp = await prisma.inspection.findFirst({
    where: { id: inspectionId, OR: ownerOr },
    select: { id: true },
  });
  if (!insp) {
    return { ok: false, status: 404, reason: "Inspection not found" };
  }
  return {
    ok: true,
    data: {
      inspectionWhere: { id: inspectionId, OR: ownerOr },
      inspectionManyWhere: { id: inspectionId, OR: ownerOr },
      childInspectionFilter: { OR: ownerOr },
    },
  };
}

/**
 * RA-7721: the write gate for Guided Capture — the owner's reach, plus the ONE
 * technician the owner assigned to the job.
 *
 * (a) Everyone `resolveInspectionWrite` admits, returned unchanged with
 *     `viaAssignment: false`.
 * (b) The assigned technician: `Inspection.technicianId` is the caller, and the
 *     caller's organisation (read from the DATABASE on this call, never the
 *     JWT) is a non-empty string equal to the job owner's organisation.
 *     Removing a technician from the team clears their organisation, so this
 *     also revokes a removed technician.
 *
 * Branch (b) returns write filters that re-check the assignment and the
 * organisation INSIDE the write statement, so a reassignment between this
 * check and the write matches 0 rows. None of them is ever `undefined`.
 *
 * Deliberately not wider than that: an unassigned colleague in the same
 * organisation is still refused, and every refusal is an opaque 404.
 */
export type AssigneeRefusalReason = "org_null" | "org_mismatch" | "owner_org_null";

export async function assertInspectionAssignedWrite(
  session: SessionLike | null,
  inspectionId: string,
): Promise<
  TenancyResult<{
    inspectionWhere: Prisma.InspectionWhereUniqueInput;
    inspectionManyWhere: Prisma.InspectionWhereInput;
    childInspectionFilter: Prisma.InspectionWhereInput;
    /** True only for branch (b): the caller is the assigned technician, not the owner's reach. */
    viaAssignment: boolean;
  }>
> {
  if (!session?.user?.id) {
    return { ok: false, status: 401, reason: "Unauthorized" };
  }
  if (isDemoInspectionId(inspectionId)) {
    return {
      ok: true,
      data: {
        inspectionWhere: { id: inspectionId },
        inspectionManyWhere: { id: inspectionId },
        // Never undefined: Prisma reads that as "no filter".
        childInspectionFilter: { id: inspectionId },
        viaAssignment: false,
      },
    };
  }
  const base = await resolveInspectionWrite(session, inspectionId);
  if (base.ok) return { ok: true, data: { ...base.data, viaAssignment: false } };
  if (base.status !== 404) return base;

  const userId = session?.user?.id;
  if (!userId) return base;

  const insp = await prisma.inspection.findUnique({
    where: { id: inspectionId },
    select: { technicianId: true, user: { select: { organizationId: true } } },
  });
  if (!insp || insp.technicianId !== userId) return base;

  const caller = await prisma.user.findUnique({
    where: { id: userId },
    select: { organizationId: true },
  });
  const orgT = caller?.organizationId;
  const ownerOrg = insp.user?.organizationId;

  let reason: AssigneeRefusalReason | null = null;
  if (typeof orgT !== "string" || orgT.length === 0) reason = "org_null";
  else if (typeof ownerOrg !== "string" || ownerOrg.length === 0) reason = "owner_org_null";
  else if (orgT !== ownerOrg) reason = "org_mismatch";
  if (reason !== null || typeof orgT !== "string") {
    // Assigned, yet refused: worth a trace. The HTTP answer stays an opaque 404.
    console.warn("[tenancy.assignee_refused]", { inspectionId, userId, reason });
    return base;
  }

  const assignment = {
    technicianId: userId,
    user: { organizationId: orgT },
  } satisfies Prisma.InspectionWhereInput;
  return {
    ok: true,
    data: {
      inspectionWhere: { id: inspectionId, ...assignment },
      inspectionManyWhere: { id: inspectionId, ...assignment },
      childInspectionFilter: assignment,
      viaAssignment: true,
    },
  };
}

/**
 * Write a CHILD record of an inspection with the caller's scope re-asserted,
 * atomically.
 *
 * `resolveInspectionWrite` hands back a scoped `where`, but a route that then
 * upserts a child keyed on `inspectionId` alone has silently dropped it. An
 * independent review found that across six assessment routes: the child upsert
 * committed on the bare id, and the scoped parent update ran afterwards as a
 * separate statement — so the child write landed even when the scope claimed
 * nothing, and nothing rolled it back.
 *
 * Here the scoped parent update IS the gate. If it claims no row the child
 * work never runs, and both live in one transaction so a later failure undoes
 * the whole thing. Returns null when the scope no longer matches; callers map
 * that to 404, never 403, so a tenant cannot learn the id exists.
 */
export async function writeWithinInspectionScope<T>(
  scopeWhere: Prisma.InspectionWhereInput,
  parentData: Prisma.InspectionUpdateManyMutationInput,
  work: (tx: Prisma.TransactionClient) => Promise<T>,
  options: {
    maxWait?: number;
    timeout?: number;
    /** Row locks to take before the parent row is touched. */
    lockFirst?: (tx: Prisma.TransactionClient) => Promise<void>;
  } = {},
): Promise<T | null> {
  const { lockFirst, ...limits } = options;
  return prisma.$transaction(async (tx) => {
    await lockFirst?.(tx);
    const claimed = await tx.inspection.updateMany({
      where: scopeWhere,
      data: parentData,
    });
    if (claimed.count === 0) return null;
    return work(tx);
  }, limits);
}

/**
 * Portal-client download tenancy: scopes by Client.id stored on the
 * portal session, NOT by the report's userId. Mirrors the pattern in
 * `app/api/portal/reports/[id]/download/route.ts`.
 */
export async function assertPortalReportTenancy(
  session:
    | (SessionLike & {
        user?: { userType?: string | null; clientId?: string | null } | null;
      })
    | null,
  reportId: string,
): Promise<TenancyResult<{ id: string; clientId: string }>> {
  if (!session?.user?.id || session.user.userType !== "client") {
    return { ok: false, status: 401, reason: "Unauthorized" };
  }
  const clientId = session.user.clientId;
  if (!clientId) {
    return { ok: false, status: 401, reason: "Client ID not bound" };
  }

  const report = await prisma.report.findFirst({
    where: { id: reportId, clientId },
    select: { id: true, clientId: true },
  });
  if (!report || !report.clientId) {
    return { ok: false, status: 404, reason: "Report not found" };
  }
  return { ok: true, data: { id: report.id, clientId: report.clientId } };
}
