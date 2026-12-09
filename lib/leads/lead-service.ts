/**
 * RA-8011 Slice B: the only place a lead is read or written for the API.
 *
 * Routes stay thin and RA-8005 (AI intake) and the Slice C board reuse this.
 * Every exported function takes the session and resolves reach itself; none
 * accepts a prepared `where` or a bare client id, so a caller cannot widen
 * what it may touch by passing a different filter (A2).
 *
 * Reach rules (A1):
 *   - reads use `resolveLeadReach`; every write, its pre-read and its re-read
 *     use `resolveLeadWriteReach`.
 *   - a lead absent under write reach but present under read reach is
 *     `LEAD_READ_ONLY` (403); absent under both is 404, one answer for
 *     "does not exist" and "not yours".
 *   - a client or a job named in a body is resolved under the caller's reach
 *     and answered 404 with a field error when it is outside it.
 *
 * The access decision is in force when the effect happens (RA-8011 discovery,
 * kind B). Reach is resolved before the transaction opens, so a write never
 * borrows a second pool connection while it holds row locks. Inside the
 * transaction the rows the decision read are locked and the caller's standing
 * is confirmed unchanged; a change in between refuses the write with 409.
 * See `holdAccessRows`.
 *
 * Every rule is checked here on what the service is handed, never only in the
 * route (kind A): input is re-parsed by the one parser, ids are validated, and
 * the WON rule is judged on the lead as it will be after the change.
 *
 * Failures come back as a value, never a throw, with a code, status, stage and
 * field map the route hands straight to `apiError`. An unexpected database
 * error is rewritten to carry only its class and Prisma code: Prisma quotes
 * the arguments of a failed call, which for a lead include its notes (A14).
 *
 * Log lines name fields, never values, and are written only after the commit
 * (A3, A12). They are a diagnostic trail, not an audit. The audit of stage
 * moves is the LeadStageHistory table (RA-8011 C1), written in updateLead's
 * transaction by this file alone.
 */
import { Prisma } from "@prisma/client";
import type { ApiErrorCode } from "@/lib/api-errors";
import {
  isPlatformReach,
  resolveInspectionReach,
  resolveLeadReach,
  resolveLeadWriteReach,
  type LeadReach,
  type SessionLike,
} from "@/lib/auth/assert-tenancy";
import { completeIdempotentSuccessInTransaction } from "@/lib/idempotency";
import { prisma } from "@/lib/prisma";
import {
  LEAD_CREATED_SELECT,
  LEAD_DTO_SELECT,
  LEAD_LIST_SELECT,
  toLeadCreatedDto,
  toLeadDto,
  toLeadListItem,
  type LeadCreatedDto,
  type LeadDto,
  type LeadListItem,
} from "./lead-dto";
import {
  parseLeadCreate,
  parseLeadId,
  parseLeadUpdate,
  type LeadCreateData,
  type LeadUpdateData,
} from "./lead-input";

export type LeadFailure = {
  ok: false;
  code: ApiErrorCode;
  status: number;
  message: string;
  /** Distinct per refusal, for the log line `apiError` writes (A8). */
  stage: string;
  fields?: Record<string, string>;
  /** Only ever a sanitised error; see `storeFailure`. */
  err?: unknown;
  /** The idempotency reservation was lost: tell the client to check, not retry. */
  uncertain?: boolean;
};

export type LeadOutcome<T> = { ok: true; data: T } | LeadFailure;

export type LeadIdempotency = {
  scope: string;
  key: string;
  path: string;
  rawBody: string;
};

export type LeadListQuery = {
  page: number;
  limit: number;
  stage?: LeadDto["stage"];
  clientId?: string;
  /**
   * "own": the caller's own organisation only (RA-8011 Slice C, D3). The board
   * lists with it, so a platform operator's board never spans tenants.
   */
  scope?: "own";
};

export type LeadPage = {
  leads: LeadListItem[];
  pagination: { page: number; limit: number; total: number; pages: number };
};

const MAX_LIMIT = 100;
/** 10,000 pages of 100 is a million rows: past any tenant, inside Prisma's skip. */
export const MAX_PAGE = 10_000;

class IdempotencyReservationLost extends Error {
  constructor() {
    super("idempotency reservation lost");
    this.name = "IdempotencyReservationLost";
  }
}

function fail(
  code: ApiErrorCode,
  status: number,
  stage: string,
  message: string,
  extra: Partial<LeadFailure> = {},
): LeadFailure {
  return { ok: false, code, status, stage, message, ...extra };
}

function validation(stage: string, fields: Record<string, string>): LeadFailure {
  return fail("VALIDATION", 400, stage, "Check the lead details.", { fields });
}

export const leadNotFound = () => fail("NOT_FOUND", 404, "lead-not-found", "Lead not found");

const clientNotFound = () =>
  fail("NOT_FOUND", 404, "client-out-of-reach", "Client not found", {
    fields: { clientId: "Choose a client." },
  });

export function reachFailure(reach: Extract<LeadReach, { ok: false }>): LeadFailure {
  const code: ApiErrorCode =
    reach.status === 401
      ? "UNAUTHORIZED"
      : reach.status === 403
        ? "FORBIDDEN"
        : "NOT_FOUND";
  return fail(code, reach.status, "reach", reach.reason);
}

function prismaCodeOf(err: unknown): string | undefined {
  return typeof err === "object" &&
    err !== null &&
    "code" in err &&
    typeof (err as { code: unknown }).code === "string"
    ? (err as { code: string }).code
    : undefined;
}

/** Postgres codes for a lost lock race: deadlock, serialisation, lock timeout. */
const LOCK_CONFLICT_CODES = new Set(["40P01", "40001", "55P03"]);

function isLockConflict(err: unknown): boolean {
  const meta =
    typeof err === "object" && err !== null && "meta" in err
      ? (err as { meta?: { code?: unknown } }).meta
      : undefined;
  return typeof meta?.code === "string" && LOCK_CONFLICT_CODES.has(meta.code);
}

/**
 * An unexpected store error as a failure. Prisma's message quotes the
 * arguments of the call that failed, and a lead's arguments are its summary
 * and notes, so the original error never leaves this file: the failure carries
 * a new error with the original's class name and Prisma code only.
 */
export function storeFailure(err: unknown, stage: string): LeadFailure {
  const code = prismaCodeOf(err);
  if (code === "P2025") {
    return fail("NOT_FOUND", 404, stage, "Lead not found");
  }
  if (code === "P2034") {
    // A deadlock or write conflict, e.g. a client delete cascading into the
    // lead this write holds. Nothing was written; the caller may retry.
    return fail(
      "CONFLICT",
      409,
      "write-conflict",
      "This lead was being changed at the same time. Try again.",
    );
  }
  if (code === "P2003") {
    return fail(
      "CONFLICT",
      409,
      stage,
      "A linked record changed; reload and try again.",
    );
  }
  if (code === "P2010" && isLockConflict(err)) {
    // A raw lock statement hit a deadlock, a serialisation failure or the
    // transaction's lock_timeout. Nothing was written; the caller may retry.
    // Named limit L-C1-4: this error shape is not observable in the PGlite
    // suite (one session), so the mapping is coded but not proven there.
    return fail(
      "CONFLICT",
      409,
      "write-conflict",
      "This lead was being changed at the same time. Try again.",
    );
  }
  const safe = new Error(`lead store failure${code ? ` (${code})` : ""}`);
  safe.name = err instanceof Error ? err.name : "UnknownError";
  return fail("INTERNAL", 500, stage, "Internal server error", { err: safe });
}

function userIdOf(session: SessionLike | null): string | null {
  return session?.user?.id ?? null;
}

/**
 * The one operator access line (A3). Every path that hands lead data to a
 * platform operator, a fresh read or write, an idempotent replay or a WON
 * retry, ends in exactly one call (RA-8011 verdict round 1, kind: operator
 * access without its line).
 */
export function logOperator(
  kind: "read" | "write",
  detail: Record<string, string | number>,
): void {
  console.warn(`[tenancy.lead_operator_${kind}]`, detail);
}

type QueryClient = Pick<Prisma.TransactionClient, "$queryRaw">;

/**
 * The parts of the caller's own row that write reach is built from: role,
 * organisation and leave. Read once before reach is resolved and again under
 * lock inside the transaction; any difference means the decision is stale.
 */
async function readStanding(
  db: QueryClient,
  actorId: string,
  lock: boolean,
): Promise<string | null> {
  const rows = await db.$queryRaw<
    {
      role: string;
      organizationId: string | null;
      organizationLeftAt: Date | null;
      organizationLeftId: string | null;
    }[]
  >(
    lock
      ? Prisma.sql`SELECT "role"::text AS "role", "organizationId", "organizationLeftAt", "organizationLeftId" FROM "User" WHERE "id" = ${actorId} FOR SHARE`
      : Prisma.sql`SELECT "role"::text AS "role", "organizationId", "organizationLeftAt", "organizationLeftId" FROM "User" WHERE "id" = ${actorId}`,
  );
  const row = rows[0];
  return row
    ? JSON.stringify([
        row.role,
        row.organizationId,
        row.organizationLeftAt ? new Date(row.organizationLeftAt).toISOString() : null,
        row.organizationLeftId,
      ])
    : null;
}

/**
 * Lock, for the rest of the transaction, the rows the write-reach decision
 * read: the client, the client's owner and the caller. Then confirm the
 * caller's standing is the one reach was resolved from. A demotion or removal
 * committed before this point refuses the write; one attempted after it waits
 * for the write to commit. The client's ownership is not compared here: the
 * reach filter is applied to the locked client row inside the transaction.
 * Shared locks: two lead writes on one client do not block each other.
 *
 * The caller's membership of the client's workspace is held too (RA-8011
 * A17, membership half): the reach filter read later in this transaction then
 * sees the member status as committed. A removal committed before this lock
 * refuses the write; one attempted after it waits for the write to commit.
 * Not covered: invite rows (named limit, RA-8011 spec A17), which feed only
 * the removed-member windows read before the transaction.
 *
 * Lock order, the same in every lead write: Lead (FOR UPDATE), Client and its
 * owner, the caller's WorkspaceMember row, the caller's User row, then on a job
 * link the Inspection and its owner. Any future writer of WorkspaceMember rows
 * that also touches Client or User rows must take them in this order, or a
 * deadlock becomes possible (answered as a 409 write-conflict, L-C1-4).
 *
 * Returns false when the standing changed.
 */
async function holdAccessRows(
  tx: Prisma.TransactionClient,
  actorId: string,
  clientId: string | null,
  standing: string | null,
): Promise<boolean> {
  if (clientId) {
    await tx.$queryRaw(
      Prisma.sql`SELECT c."id" FROM "Client" c JOIN "User" u ON u."id" = c."userId" WHERE c."id" = ${clientId} FOR SHARE OF c, u`,
    );
    await tx.$queryRaw(
      Prisma.sql`SELECT wm."id" FROM "WorkspaceMember" wm JOIN "Client" c ON c."workspaceId" = wm."workspaceId" WHERE c."id" = ${clientId} AND wm."userId" = ${actorId} FOR SHARE OF wm`,
    );
  }
  const now = await readStanding(tx, actorId, true);
  return standing !== null && now === standing;
}

const accessChanged = () =>
  fail(
    "CONFLICT",
    409,
    "access-changed",
    "Your access changed while this was saving. Reload and try again.",
  );

/**
 * The first statement of every lead write transaction: no lock in it waits
 * longer than 2 s. A wait that runs out is answered as a 409 write-conflict
 * (storeFailure), so a held row never pins a request open.
 */
async function boundLockWait(tx: Prisma.TransactionClient): Promise<void> {
  await tx.$executeRaw`SET LOCAL lock_timeout = '2s'`;
}

/** Lock a lead for this write and return its client id, or null when absent. */
async function lockLead(
  tx: Prisma.TransactionClient,
  id: string,
): Promise<string | null> {
  const rows = await tx.$queryRaw<{ clientId: string }[]>(
    Prisma.sql`SELECT "clientId" FROM "Lead" WHERE "id" = ${id} FOR UPDATE`,
  );
  return rows[0]?.clientId ?? null;
}

/**
 * A lead missing under write reach: read-only when the caller can see it under
 * read reach, otherwise not found. Runs inside the same transaction as the
 * write it explains, with a read reach resolved before that transaction.
 */
async function explainMiss(
  tx: Prisma.TransactionClient,
  readReach: LeadReach,
  id: string,
): Promise<LeadFailure> {
  if (readReach.ok) {
    const visible = await tx.lead.findFirst({
      where: { AND: [{ id }, readReach.data] },
      select: { id: true },
    });
    if (visible) {
      return fail(
        "LEAD_READ_ONLY",
        403,
        "lead-read-only",
        "You can see this lead but only its client's owner can change it.",
      );
    }
  }
  return leadNotFound();
}

/**
 * RA-8011 discovery, authorization-bypassed-on-replay: an idempotent replay is
 * answered from the cache without running `createLead`, so the route calls
 * this first. A caller who has lost write reach over the client gets the same
 * 404 a fresh create would.
 */
export async function checkLeadClientWritable(
  session: SessionLike | null,
  clientId: string,
): Promise<LeadOutcome<{ platform: boolean }>> {
  const reach = await resolveLeadWriteReach(session);
  if (!reach.ok) return reachFailure(reach);
  const id = parseLeadId(clientId);
  if (!id) return clientNotFound();
  try {
    const client = await prisma.client.findFirst({
      where: { AND: [{ id }, reach.data.client] },
      select: { id: true },
    });
    return client
      ? { ok: true, data: { platform: isPlatformReach(reach) } }
      : clientNotFound();
  } catch (err) {
    return storeFailure(err, "create-client-check");
  }
}

/**
 * A POST answered from the idempotency cache returns a lead without running
 * `createLead`, so the route reports it here. `platform` is the flag
 * `checkLeadClientWritable` returned for this request.
 */
export function noteLeadReplay(
  check: { platform: boolean },
  userId: string,
  leadId: string,
): void {
  if (check.platform) logOperator("read", { userId, leadId, action: "replay" });
}

type CreateResult =
  | { kind: "failed"; failure: LeadFailure }
  | { kind: "created"; lead: LeadCreatedDto; platform: boolean };

export async function createLead(
  session: SessionLike | null,
  data: LeadCreateData,
  idempotency?: LeadIdempotency,
): Promise<LeadOutcome<LeadCreatedDto>> {
  const userId = userIdOf(session);
  if (!session || !userId) {
    return fail("UNAUTHORIZED", 401, "reach", "Unauthorized");
  }
  // The route parsed this already; the service does not rely on it.
  const parsed = parseLeadCreate(data);
  if (!parsed.ok) return validation("create-validation", parsed.fields);
  const input = parsed.data;

  let result: CreateResult;
  try {
    const standing = await readStanding(prisma, userId, false);
    const reach = await resolveLeadWriteReach(session);
    if (!reach.ok) return reachFailure(reach);
    result = await prisma.$transaction(async (tx): Promise<CreateResult> => {
      await boundLockWait(tx);
      if (!(await holdAccessRows(tx, userId, input.clientId, standing))) {
        return { kind: "failed", failure: accessChanged() };
      }

      // The client is resolved under the WRITE reach's client filter: a manager
      // may read a colleague's client but may not file a lead against it.
      const client = await tx.client.findFirst({
        where: { AND: [{ id: input.clientId }, reach.data.client] },
        select: { id: true },
      });
      if (!client) return { kind: "failed", failure: clientNotFound() };

      const row = await tx.lead.create({
        data: {
          clientId: client.id,
          createdByUserId: userId,
          source: input.source,
          summary: input.summary,
          notes: input.notes,
        },
        select: LEAD_CREATED_SELECT,
      });
      const dto = toLeadCreatedDto(row);
      if (idempotency) {
        const completed = await completeIdempotentSuccessInTransaction({
          tx,
          scope: idempotency.scope,
          key: idempotency.key,
          method: "POST",
          path: idempotency.path,
          rawBody: idempotency.rawBody,
          responseBody: JSON.stringify({ lead: dto }),
          responseStatus: 201,
        });
        if (!completed) throw new IdempotencyReservationLost();
      }
      return { kind: "created", lead: dto, platform: isPlatformReach(reach) };
    });
  } catch (err) {
    if (err instanceof IdempotencyReservationLost) {
      return fail(
        "CONFLICT",
        409,
        "idempotency-reservation-lost",
        "Lead creation could not be verified; check its status before retrying",
        { uncertain: true },
      );
    }
    return storeFailure(err, "create");
  }

  if (result.kind === "failed") return result.failure;
  const created = result.lead;
  if (result.platform) {
    logOperator("write", { userId, leadId: created.id, action: "create" });
  }
  console.info("[lead.created]", {
    leadId: created.id,
    byUserId: userId,
    at: new Date().toISOString(),
  });
  return { ok: true, data: created };
}

export async function listLeads(
  session: SessionLike | null,
  query: LeadListQuery,
): Promise<LeadOutcome<LeadPage>> {
  const reach = await resolveLeadReach(session, {
    singleTenant: query.scope === "own",
  });
  if (!reach.ok) return reachFailure(reach);

  const limit = Math.min(MAX_LIMIT, Math.max(1, Math.trunc(query.limit) || 1));
  if (!Number.isSafeInteger(query.page) || query.page > MAX_PAGE) {
    return validation("list-page", {
      page: `Choose a page from 1 to ${MAX_PAGE}.`,
    });
  }
  const page = Math.max(1, query.page);
  const filters: Prisma.LeadWhereInput[] = [reach.data];
  if (query.stage) filters.push({ stage: query.stage });
  if (query.clientId !== undefined) {
    const clientId = parseLeadId(query.clientId);
    if (!clientId) return validation("list-client", { clientId: "Choose a client." });
    filters.push({ clientId });
  }
  const where: Prisma.LeadWhereInput = { AND: filters };

  try {
    const [rows, total] = await Promise.all([
      prisma.lead.findMany({
        where,
        select: LEAD_LIST_SELECT,
        // createdAt never changes, so a page does not drift under an edit; id
        // breaks ties from one bulk insert.
        orderBy: [{ createdAt: "desc" }, { id: "desc" }],
        skip: (page - 1) * limit,
        take: limit,
      }),
      prisma.lead.count({ where }),
    ]);
    if (isPlatformReach(reach)) {
      logOperator("read", {
        userId: userIdOf(session) ?? "",
        count: rows.length,
        action: "list",
      });
    }
    return {
      ok: true,
      data: {
        leads: rows.map(toLeadListItem),
        pagination: { page, limit, total, pages: Math.ceil(total / limit) },
      },
    };
  } catch (err) {
    return storeFailure(err, "list");
  }
}

export async function getLead(
  session: SessionLike | null,
  id: string,
): Promise<LeadOutcome<LeadDto>> {
  const reach = await resolveLeadReach(session);
  if (!reach.ok) return reachFailure(reach);
  // An id that cannot name a row is a lead that does not exist.
  if (!parseLeadId(id)) return leadNotFound();
  try {
    const row = await prisma.lead.findFirst({
      where: { AND: [{ id }, reach.data] },
      select: LEAD_DTO_SELECT,
    });
    if (!row) return leadNotFound();
    if (isPlatformReach(reach)) {
      logOperator("read", {
        userId: userIdOf(session) ?? "",
        leadId: id,
        action: "get",
      });
    }
    return { ok: true, data: toLeadDto(row) };
  } catch (err) {
    return storeFailure(err, "get");
  }
}

type UpdateResult =
  | { kind: "failed"; failure: LeadFailure }
  | { kind: "retry"; lead: LeadDto; platform: boolean }
  | {
      kind: "changed";
      lead: LeadDto;
      fromStage: LeadDto["stage"];
      fields: string[];
      platform: boolean;
      at: Date;
    };

/** The columns a patch writes, copied by name: never a spread of the input. */
function writeFields(patch: LeadUpdateData): Prisma.LeadUncheckedUpdateManyInput {
  const out: Prisma.LeadUncheckedUpdateManyInput = {};
  if (patch.source !== undefined) out.source = patch.source;
  if (patch.summary !== undefined) out.summary = patch.summary;
  if (patch.notes !== undefined) out.notes = patch.notes;
  if (patch.stage !== undefined) out.stage = patch.stage;
  if (patch.lostReason !== undefined) out.lostReason = patch.lostReason;
  if (patch.inspectionId !== undefined) out.inspectionId = patch.inspectionId;
  return out;
}

/**
 * Edit a lead as a compare-and-set on `updatedAt` (A5). The lead and the rows
 * the access decision reads are locked first, reach is resolved after the
 * lock, and the guarded write returns the row it wrote, so nothing is read
 * outside the decision. When the write matches nothing the lead is re-read to
 * say why: not found, read-only, or stale (the only case left, 409).
 */
export async function updateLead(
  session: SessionLike | null,
  id: string,
  data: LeadUpdateData,
  expectedUpdatedAt: Date,
): Promise<LeadOutcome<LeadDto>> {
  const userId = userIdOf(session);
  if (!session || !userId) {
    return fail("UNAUTHORIZED", 401, "reach", "Unauthorized");
  }
  // The route parsed this already; the service does not rely on it.
  const parsed = parseLeadUpdate(data);
  if (!parsed.ok) return validation("update-validation", parsed.fields);
  const patch = parsed.data;
  if (!parseLeadId(id)) return leadNotFound();

  let result: UpdateResult;
  try {
    // Every reach this write may need is resolved now, before any lock.
    const standing = await readStanding(prisma, userId, false);
    const reach = await resolveLeadWriteReach(session);
    if (!reach.ok) return reachFailure(reach);
    const readReach = await resolveLeadReach(session);
    const inspectionReach =
      typeof patch.inspectionId === "string"
        ? await resolveInspectionReach(session)
        : null;
    result = await prisma.$transaction(async (tx): Promise<UpdateResult> => {
      await boundLockWait(tx);
      const clientId = await lockLead(tx, id);
      if (!(await holdAccessRows(tx, userId, clientId, standing))) {
        return { kind: "failed", failure: accessChanged() };
      }

      const current = await tx.lead.findFirst({
        where: { AND: [{ id }, reach.data] },
        select: LEAD_DTO_SELECT,
      });
      if (!current) {
        return { kind: "failed", failure: await explainMiss(tx, readReach, id) };
      }

      // A retry of a WON write that already landed: same job, already WON.
      // Answered with the stored lead whatever the If-Match says, so a client
      // that lost the first reply is not sent round the 409 loop.
      const onlyLinking = Object.keys(patch).every(
        (key) => key === "stage" || key === "inspectionId" || key === "lostReason",
      );
      if (
        onlyLinking &&
        patch.stage === "WON" &&
        current.stage === "WON" &&
        patch.inspectionId === current.inspectionId
      ) {
        return { kind: "retry", lead: toLeadDto(current), platform: isPlatformReach(reach) };
      }

      // A6, judged on the lead as it will be after the change, whichever
      // fields the patch names: a won lead keeps its stage and its job.
      const nextStage = patch.stage ?? current.stage;
      const nextJob =
        patch.inspectionId !== undefined ? patch.inspectionId : current.inspectionId;
      if (
        current.stage === "WON" &&
        (nextStage !== "WON" || nextJob !== current.inspectionId)
      ) {
        return {
          kind: "failed",
          failure: fail(
            "LEAD_WON_FINAL",
            409,
            "won-final",
            "A won lead cannot be moved to another stage or another job.",
          ),
        };
      }

      // Any job this write links is checked under reach, with its row held.
      if (nextJob && nextJob !== current.inspectionId) {
        await tx.$queryRaw(
          Prisma.sql`SELECT "id" FROM "Inspection" WHERE "id" = ${nextJob} FOR SHARE`,
        );
        // The job's owner is what inspection reach reads; hold it too.
        await tx.$queryRaw(
          Prisma.sql`SELECT u."id" FROM "User" u JOIN "Inspection" i ON i."userId" = u."id" WHERE i."id" = ${nextJob} FOR SHARE OF u`,
        );
        const job = inspectionReach?.ok
          ? await tx.inspection.findFirst({
              where: {
                AND: [
                  { id: nextJob, clientId: current.clientId },
                  inspectionReach.data,
                ],
              },
              select: { id: true },
            })
          : null;
        if (!job) {
          return {
            kind: "failed",
            failure: fail(
              "NOT_FOUND",
              404,
              "inspection-out-of-reach",
              "Job not found",
              { fields: { inspectionId: "Choose the job this lead became." } },
            ),
          };
        }
      }

      const now = new Date();
      const stageChanged = patch.stage !== undefined && patch.stage !== current.stage;
      const written = await tx.lead.updateManyAndReturn({
        where: { AND: [{ id, updatedAt: expectedUpdatedAt }, reach.data] },
        data: {
          ...writeFields(patch),
          updatedAt: now,
          ...(stageChanged ? { stageChangedAt: now } : {}),
        },
        select: LEAD_DTO_SELECT,
      });
      if (written.length !== 1) {
        // Nothing matched: gone, not the caller's, or edited since they read it.
        const stillThere = await tx.lead.findFirst({
          where: { AND: [{ id }, reach.data] },
          select: { id: true },
        });
        return {
          kind: "failed",
          failure: stillThere
            ? fail(
                "CONFLICT",
                409,
                "cas-stale",
                "This lead changed since you opened it. Reload and try again.",
              )
            : await explainMiss(tx, readReach, id),
        };
      }
      const platform = isPlatformReach(reach);
      if (stageChanged) {
        // The one writer of stage history (RA-8011 C1). Same transaction as
        // the lead, same time as stageChangedAt: a failed insert rolls the
        // move back. A move to LOST starts the 24-month retention clock.
        await tx.leadStageHistory.create({
          data: {
            leadId: id,
            fromStage: current.stage,
            toStage: written[0].stage,
            changedByUserId: userId,
            viaPlatformOperator: platform,
            changedAt: now,
          },
          select: { id: true },
        });
      }
      return {
        kind: "changed",
        lead: toLeadDto(written[0]),
        fromStage: current.stage,
        fields: Object.keys(patch),
        platform,
        at: now,
      };
    });
  } catch (err) {
    // The only unique column this write can hit is the job link (A7).
    if (prismaCodeOf(err) === "P2002") {
      return fail(
        "INSPECTION_ALREADY_WON",
        409,
        "won-link-taken",
        "That job is already linked to another lead.",
      );
    }
    return storeFailure(err, "update");
  }

  if (result.kind === "failed") return result.failure;
  if (result.kind === "retry") {
    if (result.platform) logOperator("read", { userId, leadId: id, action: "won-retry" });
    return { ok: true, data: result.lead };
  }

  if (result.platform) {
    logOperator("write", { userId, leadId: id, action: "update" });
  }
  console.info("[lead.changed]", {
    leadId: id,
    byUserId: userId,
    fields: result.fields,
    fromStage: result.fromStage,
    toStage: result.lead.stage,
    at: result.at.toISOString(),
  });
  return { ok: true, data: result.lead };
}

type DeleteResult = { failure: LeadFailure } | { failure: null; platform: boolean };

export async function deleteLead(
  session: SessionLike | null,
  id: string,
): Promise<LeadOutcome<null>> {
  const userId = userIdOf(session);
  if (!session || !userId) {
    return fail("UNAUTHORIZED", 401, "reach", "Unauthorized");
  }
  if (!parseLeadId(id)) return leadNotFound();

  let outcome: DeleteResult;
  try {
    const standing = await readStanding(prisma, userId, false);
    const reach = await resolveLeadWriteReach(session);
    if (!reach.ok) return reachFailure(reach);
    const readReach = await resolveLeadReach(session);
    outcome = await prisma.$transaction(async (tx): Promise<DeleteResult> => {
      await boundLockWait(tx);
      const clientId = await lockLead(tx, id);
      if (!(await holdAccessRows(tx, userId, clientId, standing))) {
        return { failure: accessChanged() };
      }
      const removed = await tx.lead.deleteMany({
        where: { AND: [{ id }, reach.data] },
      });
      return removed.count === 1
        ? { failure: null, platform: isPlatformReach(reach) }
        : { failure: await explainMiss(tx, readReach, id) };
    });
  } catch (err) {
    return storeFailure(err, "delete");
  }
  if (outcome.failure) return outcome.failure;

  if (outcome.platform) {
    logOperator("write", { userId, leadId: id, action: "delete" });
  }
  console.info("[lead.deleted]", {
    leadId: id,
    byUserId: userId,
    at: new Date().toISOString(),
  });
  return { ok: true, data: null };
}
