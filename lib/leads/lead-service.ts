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
 * Failures come back as a value, never a throw, with a code, status, stage and
 * field map the route hands straight to `apiError`. An unexpected database
 * error is rewritten to carry only its class and Prisma code: Prisma quotes
 * the arguments of a failed call, which for a lead include its notes (A14).
 *
 * Log lines name fields, never values, and are written only after the commit
 * (A3, A12). They are a diagnostic trail, not an audit: there is no lead
 * history table in this slice.
 */
import type { Prisma } from "@prisma/client";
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
import type { LeadCreateData, LeadUpdateData } from "./lead-input";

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
};

export type LeadPage = {
  leads: LeadListItem[];
  pagination: { page: number; limit: number; total: number; pages: number };
};

const MAX_LIMIT = 100;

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

function reachFailure(reach: Extract<LeadReach, { ok: false }>): LeadFailure {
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

/**
 * An unexpected store error as a failure. Prisma's message quotes the
 * arguments of the call that failed, and a lead's arguments are its summary
 * and notes, so the original error never leaves this file: the failure carries
 * a new error with the original's class name and Prisma code only.
 */
function storeFailure(err: unknown, stage: string): LeadFailure {
  const code = prismaCodeOf(err);
  if (code === "P2025") {
    return fail("NOT_FOUND", 404, stage, "Lead not found");
  }
  if (code === "P2003") {
    return fail(
      "CONFLICT",
      409,
      stage,
      "A linked record changed; reload and try again.",
    );
  }
  const safe = new Error(`lead store failure${code ? ` (${code})` : ""}`);
  safe.name = err instanceof Error ? err.name : "UnknownError";
  return fail("INTERNAL", 500, stage, "Internal server error", { err: safe });
}

function userIdOf(session: SessionLike | null): string | null {
  return session?.user?.id ?? null;
}

function logOperator(
  kind: "read" | "write",
  detail: Record<string, string | number>,
): void {
  console.warn(`[tenancy.lead_operator_${kind}]`, detail);
}

/**
 * A lead missing under write reach: read-only when the caller can see it under
 * read reach, otherwise not found. Runs inside the same transaction as the
 * write it explains.
 */
async function explainMiss(
  tx: Prisma.TransactionClient,
  session: SessionLike,
  id: string,
): Promise<LeadFailure> {
  const readReach = await resolveLeadReach(session);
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
  return fail("NOT_FOUND", 404, "lead-not-found", "Lead not found");
}

export async function createLead(
  session: SessionLike | null,
  data: LeadCreateData,
  idempotency?: LeadIdempotency,
): Promise<LeadOutcome<LeadCreatedDto>> {
  const userId = userIdOf(session);
  const reach = await resolveLeadWriteReach(session);
  if (!reach.ok || !userId) {
    return reach.ok
      ? fail("UNAUTHORIZED", 401, "reach", "Unauthorized")
      : reachFailure(reach);
  }

  try {
    // The client is resolved under the WRITE reach's client filter: a manager
    // may read a colleague's client but may not file a lead against it.
    const client = await prisma.client.findFirst({
      where: { AND: [{ id: data.clientId }, reach.data.client] },
      select: { id: true },
    });
    if (!client) {
      return fail(
        "NOT_FOUND",
        404,
        "client-out-of-reach",
        "Client not found",
        { fields: { clientId: "Choose a client." } },
      );
    }

    const created = await prisma.$transaction(async (tx) => {
      const row = await tx.lead.create({
        data: {
          clientId: client.id,
          createdByUserId: userId,
          source: data.source,
          summary: data.summary,
          notes: data.notes,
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
      return dto;
    });

    if (isPlatformReach(reach)) {
      logOperator("write", { userId, leadId: created.id, action: "create" });
    }
    console.info("[lead.created]", {
      leadId: created.id,
      byUserId: userId,
      at: new Date().toISOString(),
    });
    return { ok: true, data: created };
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
}

export async function listLeads(
  session: SessionLike | null,
  query: LeadListQuery,
): Promise<LeadOutcome<LeadPage>> {
  const reach = await resolveLeadReach(session);
  if (!reach.ok) return reachFailure(reach);

  const limit = Math.min(MAX_LIMIT, Math.max(1, Math.trunc(query.limit) || 1));
  const page = Math.max(1, Math.trunc(query.page) || 1);
  const filters: Prisma.LeadWhereInput[] = [reach.data];
  if (query.stage) filters.push({ stage: query.stage });
  if (query.clientId) filters.push({ clientId: query.clientId });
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
  try {
    const row = await prisma.lead.findFirst({
      where: { AND: [{ id }, reach.data] },
      select: LEAD_DTO_SELECT,
    });
    if (!row) return fail("NOT_FOUND", 404, "lead-not-found", "Lead not found");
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
  | { kind: "retry"; lead: LeadDto }
  | {
      kind: "changed";
      lead: LeadDto;
      fromStage: LeadDto["stage"];
      fields: string[];
    };

/**
 * Edit a lead as a compare-and-set on `updatedAt` (A5). The pre-read, the
 * guarded `updateMany` and the read-back share one transaction; when the
 * guarded write matches nothing the lead is re-read to say why: not found,
 * read-only, or stale (the only case left, 409).
 */
export async function updateLead(
  session: SessionLike | null,
  id: string,
  data: LeadUpdateData,
  expectedUpdatedAt: Date,
): Promise<LeadOutcome<LeadDto>> {
  const userId = userIdOf(session);
  const reach = await resolveLeadWriteReach(session);
  if (!reach.ok || !userId || !session) {
    return reach.ok
      ? fail("UNAUTHORIZED", 401, "reach", "Unauthorized")
      : reachFailure(reach);
  }

  let result: UpdateResult;
  try {
    result = await prisma.$transaction(async (tx): Promise<UpdateResult> => {
      const current = await tx.lead.findFirst({
        where: { AND: [{ id }, reach.data] },
        select: LEAD_DTO_SELECT,
      });
      if (!current) {
        return { kind: "failed", failure: await explainMiss(tx, session, id) };
      }

      // A retry of a WON write that already landed: same job, already WON.
      // Answered with the stored lead whatever the If-Match says, so a client
      // that lost the first reply is not sent round the 409 loop.
      const onlyLinking = Object.keys(data).every(
        (key) => key === "stage" || key === "inspectionId" || key === "lostReason",
      );
      if (
        onlyLinking &&
        data.stage === "WON" &&
        current.stage === "WON" &&
        data.inspectionId === current.inspectionId
      ) {
        return { kind: "retry", lead: toLeadDto(current) };
      }

      // A6: a won lead keeps its stage and its job. Moving it to another job
      // unlinks the first job exactly as leaving WON would, so both are refused.
      if (
        current.stage === "WON" &&
        data.stage &&
        (data.stage !== "WON" || data.inspectionId !== current.inspectionId)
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

      if (data.stage === "WON" && data.inspectionId) {
        const inspectionReach = await resolveInspectionReach(session);
        const job = inspectionReach.ok
          ? await tx.inspection.findFirst({
              where: {
                AND: [
                  { id: data.inspectionId, clientId: current.clientId },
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
      const stageChanged = data.stage !== undefined && data.stage !== current.stage;
      const written = await tx.lead.updateMany({
        where: { AND: [{ id, updatedAt: expectedUpdatedAt }, reach.data] },
        data: {
          ...data,
          updatedAt: now,
          ...(stageChanged ? { stageChangedAt: now } : {}),
        },
      });
      if (written.count !== 1) {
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
            : await explainMiss(tx, session, id),
        };
      }
      const after = await tx.lead.findFirst({
        where: { id },
        select: LEAD_DTO_SELECT,
      });
      if (!after) {
        return {
          kind: "failed",
          failure: fail("NOT_FOUND", 404, "lead-not-found", "Lead not found"),
        };
      }
      return {
        kind: "changed",
        lead: toLeadDto(after),
        fromStage: current.stage,
        fields: Object.keys(data),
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
  if (result.kind === "retry") return { ok: true, data: result.lead };

  if (isPlatformReach(reach)) {
    logOperator("write", { userId, leadId: id, action: "update" });
  }
  console.info("[lead.changed]", {
    leadId: id,
    byUserId: userId,
    fields: result.fields,
    fromStage: result.fromStage,
    toStage: result.lead.stage,
    at: new Date().toISOString(),
  });
  return { ok: true, data: result.lead };
}

export async function deleteLead(
  session: SessionLike | null,
  id: string,
): Promise<LeadOutcome<null>> {
  const userId = userIdOf(session);
  const reach = await resolveLeadWriteReach(session);
  if (!reach.ok || !userId || !session) {
    return reach.ok
      ? fail("UNAUTHORIZED", 401, "reach", "Unauthorized")
      : reachFailure(reach);
  }

  let failure: LeadFailure | null = null;
  try {
    failure = await prisma.$transaction(async (tx) => {
      const removed = await tx.lead.deleteMany({
        where: { AND: [{ id }, reach.data] },
      });
      return removed.count === 1 ? null : explainMiss(tx, session, id);
    });
  } catch (err) {
    return storeFailure(err, "delete");
  }
  if (failure) return failure;

  if (isPlatformReach(reach)) {
    logOperator("write", { userId, leadId: id, action: "delete" });
  }
  console.info("[lead.deleted]", {
    leadId: id,
    byUserId: userId,
    at: new Date().toISOString(),
  });
  return { ok: true, data: null };
}
