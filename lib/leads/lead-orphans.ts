/**
 * RA-8011 Slice C: the "Needs attention" report. Read only: this module
 * contains no write call (contract check B11), and it never repairs a row.
 *
 * Five kinds, each a lead (or a job) that nobody will act on unprompted:
 *
 *   CLIENT_ARCHIVED     an open lead whose client is archived
 *   CLIENT_OWNER_LEFT   an open lead whose client's owner has left the
 *                       business and whose client has no workspace, or no
 *                       ACTIVE member in it, to pick the lead up
 *   WON_JOB_GONE        a won lead whose job was deleted (won leads cannot be
 *                       relinked, so these stay listed as a record)
 *   WON_JOB_DETACHED    a won lead whose job now belongs to another client, or
 *                       to none
 *   JOB_WITHOUT_LEAD    a job, created on or after its client's earliest open
 *                       lead, that no lead was won into (Slice B A13)
 *
 * "Client gone" cannot happen: deleting a client deletes its leads.
 *
 * Tenancy: lead reach is single-tenant (D3), so a platform operator sees only
 * their own organisation here; reach is applied before every limit (D1), and
 * `truncated` is decided from the caller's own rows. Orphans outside the
 * caller's reach are not reported (named limit). A row carries the lead's ids
 * and stage only: never the job's client, a summary, notes or a reason.
 *
 * All or nothing: the reads run in one transaction with a 3 s statement
 * timeout, and any failure fails the whole report, so a partial report can
 * never read as "nothing needs attention".
 */
import type { Prisma } from "@prisma/client";
import { prisma } from "@/lib/prisma";
import {
  isPlatformReach,
  resolveInspectionReach,
  resolveLeadReach,
  type SessionLike,
} from "@/lib/auth/assert-tenancy";
import type { LeadDto } from "./lead-dto";
import {
  logOperator,
  reachFailure,
  storeFailure,
  type LeadOutcome,
} from "./lead-service";

export const LEAD_ORPHAN_KINDS = [
  "CLIENT_ARCHIVED",
  "CLIENT_OWNER_LEFT",
  "WON_JOB_GONE",
  "WON_JOB_DETACHED",
  "JOB_WITHOUT_LEAD",
] as const;

export type LeadOrphanKind = (typeof LEAD_ORPHAN_KINDS)[number];

/** One row of the report: the lead's own ids and stage, nothing else. */
export type LeadOrphanItem = {
  leadId: string;
  stage: LeadDto["stage"];
  clientId: string;
  inspectionId: string | null;
};

export type LeadOrphanKindResult = {
  items: LeadOrphanItem[];
  /** Exact unless `truncated`, when it counts only the rows that were read. */
  count: number;
  /** True when the read window filled, so there may be more than `count`. */
  truncated: boolean;
};

export type LeadOrphanReport = {
  kinds: Record<LeadOrphanKind, LeadOrphanKindResult>;
};

/** Rows shown per kind. */
export const ORPHAN_ITEMS_MAX = 50;
/** Rows read for a kind compared in code (kinds 4 and 5). */
export const ORPHAN_WINDOW = 2000;

const OPEN: Prisma.LeadWhereInput = { stage: { notIn: ["WON", "LOST"] } };

const ITEM_SELECT = {
  id: true,
  stage: true,
  clientId: true,
  inspectionId: true,
} as const satisfies Prisma.LeadSelect;

type ItemRow = Prisma.LeadGetPayload<{ select: typeof ITEM_SELECT }>;

function toItem(row: ItemRow): LeadOrphanItem {
  return {
    leadId: row.id,
    stage: row.stage,
    clientId: row.clientId,
    inspectionId: row.inspectionId,
  };
}

type Tx = Prisma.TransactionClient;

/** A kind whose filter Prisma can express: exact count, newest first. */
async function exactKind(
  tx: Tx,
  where: Prisma.LeadWhereInput,
): Promise<LeadOrphanKindResult> {
  const rows = await tx.lead.findMany({
    where,
    select: ITEM_SELECT,
    orderBy: [{ createdAt: "desc" }, { id: "desc" }],
    take: ORPHAN_ITEMS_MAX,
  });
  const count = await tx.lead.count({ where });
  return { items: rows.map(toItem), count, truncated: false };
}

/**
 * Kind 4: Prisma cannot compare two columns across a relation, so the
 * caller's own won leads with a job are read (reach first, then the window)
 * and compared in code.
 */
async function wonJobDetached(
  tx: Tx,
  reach: Prisma.LeadWhereInput,
  window: number,
): Promise<LeadOrphanKindResult> {
  const rows = await tx.lead.findMany({
    where: { AND: [reach, { stage: "WON" }, { inspectionId: { not: null } }] },
    select: { ...ITEM_SELECT, inspection: { select: { clientId: true } } },
    orderBy: [{ createdAt: "desc" }, { id: "desc" }],
    take: window,
  });
  const detached = rows.filter((row) => row.inspection?.clientId !== row.clientId);
  return {
    items: detached.slice(0, ORPHAN_ITEMS_MAX).map(toItem),
    count: detached.length,
    truncated: rows.length === window,
  };
}

/**
 * Kind 5: jobs on a client with an open lead, created on or after that
 * client's earliest open lead, that no lead was won into. Each row names the
 * client's earliest open lead, the one the job most likely came from.
 */
async function jobWithoutLead(
  tx: Tx,
  reach: Prisma.LeadWhereInput,
  jobReach: Prisma.InspectionWhereInput,
  window: number,
): Promise<LeadOrphanKindResult> {
  const open = await tx.lead.findMany({
    where: { AND: [reach, OPEN] },
    select: { ...ITEM_SELECT, createdAt: true },
    orderBy: [{ createdAt: "asc" }, { id: "asc" }],
    take: window,
  });
  const earliest = new Map<string, (typeof open)[number]>();
  for (const lead of open) {
    if (!earliest.has(lead.clientId)) earliest.set(lead.clientId, lead);
  }
  if (earliest.size === 0) {
    return { items: [], count: 0, truncated: open.length === window };
  }
  const jobs = await tx.inspection.findMany({
    where: {
      AND: [jobReach, { clientId: { in: [...earliest.keys()] } }, { lead: null }],
    },
    select: { id: true, clientId: true, createdAt: true },
    orderBy: [{ createdAt: "desc" }, { id: "desc" }],
    take: window,
  });
  const items: LeadOrphanItem[] = [];
  for (const job of jobs) {
    const lead = job.clientId ? earliest.get(job.clientId) : undefined;
    if (lead && job.createdAt >= lead.createdAt) {
      items.push({
        leadId: lead.id,
        stage: lead.stage,
        clientId: lead.clientId,
        inspectionId: job.id,
      });
    }
  }
  return {
    items: items.slice(0, ORPHAN_ITEMS_MAX),
    count: items.length,
    truncated: open.length === window || jobs.length === window,
  };
}

export async function findLeadOrphans(
  session: SessionLike | null,
  options: { window?: number } = {},
): Promise<LeadOutcome<LeadOrphanReport>> {
  const window = options.window ?? ORPHAN_WINDOW;
  const reach = await resolveLeadReach(session, { singleTenant: true });
  if (!reach.ok) return reachFailure(reach);
  const jobReach = await resolveInspectionReach(session);
  if (!jobReach.ok) return reachFailure(jobReach);

  let kinds: LeadOrphanReport["kinds"];
  try {
    kinds = await prisma.$transaction(async (tx) => {
      // A read-only transaction setting: bounds every read below to 3 s.
      await tx.$queryRaw`SELECT set_config('statement_timeout', '3s', true)`;
      const scoped = (where: Prisma.LeadWhereInput) => ({ AND: [reach.data, where] });
      return {
        CLIENT_ARCHIVED: await exactKind(tx, scoped({ ...OPEN, client: { status: "ARCHIVED" } })),
        CLIENT_OWNER_LEFT: await exactKind(
          tx,
          scoped({
            ...OPEN,
            client: {
              user: { organizationLeftAt: { not: null } },
              OR: [
                { workspaceId: null },
                { workspace: { members: { none: { status: "ACTIVE" } } } },
              ],
            },
          }),
        ),
        WON_JOB_GONE: await exactKind(tx, scoped({ stage: "WON", inspectionId: null })),
        WON_JOB_DETACHED: await wonJobDetached(tx, reach.data, window),
        JOB_WITHOUT_LEAD: await jobWithoutLead(tx, reach.data, jobReach.data, window),
      };
    });
  } catch (err) {
    return storeFailure(err, "orphans-read");
  }

  // Single-tenant reach is never the platform one; kept so a later change to
  // the reach option cannot hand cross-tenant ids over without the line.
  if (isPlatformReach(reach)) {
    const leadIds = LEAD_ORPHAN_KINDS.flatMap((k) => kinds[k].items.map((i) => i.leadId));
    logOperator("read", {
      userId: session?.user?.id ?? "",
      action: "orphans",
      leadIds: [...new Set(leadIds)].join(","),
    });
  }
  return { ok: true, data: { kinds } };
}
