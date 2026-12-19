import { NextRequest, NextResponse } from "next/server";
import { getServerSession } from "next-auth";
import { authOptions } from "@/lib/auth";
import type { Prisma } from "@prisma/client";
import { prisma } from "@/lib/prisma";
import { applyRateLimit } from "@/lib/rate-limiter";
import { withIdempotency } from "@/lib/idempotency";
import { apiError, fromException } from "@/lib/api-errors";
import {
  assertInspectionAssignedWrite,
  assertInspectionReadable,
  writeWithinInspectionScope,
} from "@/lib/auth/assert-tenancy";
import type { StoredMakeSafeRow } from "@/lib/compliance/make-safe-actions";
import {
  decideMakeSafeListForInspection,
  MAKE_SAFE_DECISION_SELECT,
} from "@/lib/compliance/make-safe-list";

// RA-1136a: Make-Safe compliance gate
// General Insurance Code of Practice 2020 · AS/NZS 1170.0 · WHS Regulations 2011

type RouteContext = { params: Promise<{ id: string }> };

// RA-8327: the list this job is checked against (fire or standard), decided
// by the same owner as the submit gate and the intake seed. `history` is the
// rows recorded on the other list: shown read-only, never accepted for write.
async function jobActionList<R extends StoredMakeSafeRow>(
  inspectionId: string,
  rows?: readonly R[],
) {
  const [inspection, stored] = await Promise.all([
    prisma.inspection.findUnique({
      where: { id: inspectionId },
      select: { claimType: true },
    }),
    rows ??
      prisma.makeSafeAction.findMany({
        where: { inspectionId },
        select: MAKE_SAFE_DECISION_SELECT,
        take: 20,
      }),
  ]);
  return decideMakeSafeListForInspection(
    inspectionId,
    inspection?.claimType ?? null,
    stored as readonly R[],
  );
}

// ── Auth + ownership guard ─────────────────────────────────────────────────

// RA-7755: GET reads with the organisation read reach. D-028: POST and PATCH
// change rows, so they take the owner's write reach plus the technician
// assigned to the job; an unassigned colleague is still refused.
async function authorise(
  request: NextRequest,
  inspectionId: string,
  intent: "read" | "write" = "write",
) {
  const session = await getServerSession(authOptions);
  if (!session?.user?.id) {
    return {
      error: apiError(request, {
        code: "UNAUTHORIZED",
        message: "Unauthorized",
        status: 401,
      }),
    };
  }

  const rateLimited = await applyRateLimit(request, {
    windowMs: 60_000,
    maxRequests: 30,
    prefix: "make-safe",
    key: session.user.id,
  });
  if (rateLimited) return { error: rateLimited };

  let writeScope: Prisma.InspectionWhereInput | undefined;
  let inspection: boolean;
  if (intent === "read") {
    inspection = (await assertInspectionReadable(session, inspectionId)).ok;
  } else {
    const tenancy = await assertInspectionAssignedWrite(session, inspectionId);
    inspection = tenancy.ok;
    writeScope = tenancy.ok ? tenancy.data.inspectionManyWhere : undefined;
  }
  if (!inspection) {
    return {
      error: apiError(request, {
        code: "NOT_FOUND",
        message: "Inspection not found",
        status: 404,
      }),
    };
  }

  return { userId: session.user.id, writeScope };
}

// ── GET — list all MakeSafeAction rows for this inspection ─────────────────

export async function GET(request: NextRequest, { params }: RouteContext) {
  try {
    const { id } = await params;
    const auth = await authorise(request, id, "read");
    if (auth.error) return auth.error;

    const rows = await prisma.makeSafeAction.findMany({
      where: { inspectionId: id },
      orderBy: { action: "asc" },
      take: 20,
      select: {
        id: true,
        action: true,
        applicable: true,
        completed: true,
        completedAt: true,
        completedByUserId: true,
        notes: true,
        createdAt: true,
        updatedAt: true,
      },
    });

    // `actions` names the list the checklist draws; `history` holds the rows
    // recorded on the other list (read-only); `data` is unchanged.
    const { actions, history } = await jobActionList(id, rows);
    return NextResponse.json({ data: rows, actions, history });
  } catch (err) {
    return fromException(request, err, { stage: "make-safe-get" });
  }
}

// ── POST — upsert a single MakeSafeAction ─────────────────────────────────

export async function POST(request: NextRequest, { params }: RouteContext) {
  const { id } = await params;
  const auth = await authorise(request, id);
  if (auth.error) return auth.error;
  const userId = auth.userId!;
  const writeScope = auth.writeScope!;

  // RA-1266: upserts a MakeSafeAction — retry without idempotency would
  // bump the same completed-transition counter twice.
  return withIdempotency(request, userId, async (rawBody) => {
    try {
      let body: any;
      try {
        body = rawBody ? JSON.parse(rawBody) : {};
      } catch {
        return apiError(request, {
          code: "VALIDATION",
          message: "Invalid JSON body",
          status: 400,
        });
      }
      const { action, applicable, completed, notes } = body as {
        action: string;
        applicable?: boolean;
        completed?: boolean;
        notes?: string;
      };

      const allowed: readonly string[] = (await jobActionList(id)).actions;
      if (!action || !allowed.includes(action)) {
        return apiError(request, {
          code: "VALIDATION",
          message: `Invalid action. Must be one of: ${allowed.join(", ")}`,
          status: 400,
        });
      }

      // Read existing row to detect completed transition
      const existing = await prisma.makeSafeAction.findUnique({
        where: { inspectionId_action: { inspectionId: id, action } },
        select: { completed: true },
      });

      const wasCompleted = existing?.completed ?? false;
      const nowCompleted = completed ?? wasCompleted;
      const transitioningToCompleted = !wasCompleted && nowCompleted;

      // D-028: re-check the caller's reach inside the write, so a
      // reassignment between the check and the write changes 0 rows.
      const result = await writeWithinInspectionScope(
        writeScope,
        { updatedAt: new Date() },
        (tx) =>
          tx.makeSafeAction.upsert({
            where: { inspectionId_action: { inspectionId: id, action } },
            create: {
              inspectionId: id,
              action,
              applicable: applicable ?? true,
              completed: nowCompleted,
              completedAt: nowCompleted ? new Date() : null,
              completedByUserId: nowCompleted ? auth.userId : null,
              notes: notes ?? null,
            },
            update: {
              ...(applicable !== undefined && { applicable }),
              ...(completed !== undefined && {
                completed,
                ...(transitioningToCompleted && {
                  completedAt: new Date(),
                  completedByUserId: auth.userId,
                }),
              }),
              ...(notes !== undefined && { notes }),
            },
            select: {
              id: true,
              action: true,
              applicable: true,
              completed: true,
              completedAt: true,
              notes: true,
            },
          }),
      );
      if (!result) {
        return apiError(request, {
          code: "NOT_FOUND",
          message: "Inspection not found",
          status: 404,
        });
      }

      return NextResponse.json({ data: result }, { status: 200 });
    } catch (err) {
      return fromException(request, err, { stage: "make-safe-post" });
    }
  });
}

// ── PATCH — batch-update multiple MakeSafeAction rows ────────────────────

export async function PATCH(request: NextRequest, { params }: RouteContext) {
  try {
    const { id } = await params;
    const auth = await authorise(request, id);
    if (auth.error) return auth.error;

    const body = await request.json();
    const { actions } = body as {
      actions: Array<{
        action: string;
        applicable?: boolean;
        completed?: boolean;
        notes?: string;
      }>;
    };

    if (!Array.isArray(actions) || actions.length === 0) {
      return apiError(request, {
        code: "VALIDATION",
        message: "Body must include a non-empty actions array",
        status: 400,
      });
    }

    // Validate all action names up-front before any DB writes
    const allowed: readonly string[] = (await jobActionList(id)).actions;
    const invalid = actions.filter((a) => !allowed.includes(a.action));
    if (invalid.length > 0) {
      return apiError(request, {
        code: "VALIDATION",
        message: `Invalid action names: ${invalid.map((a) => a.action).join(", ")}. Must be one of: ${allowed.join(", ")}`,
        status: 400,
      });
    }

    // Load existing rows to detect completed transitions
    const existing = await prisma.makeSafeAction.findMany({
      where: { inspectionId: id, action: { in: actions.map((a) => a.action) } },
      select: { action: true, completed: true },
      take: 10,
    });
    const existingMap = new Map(existing.map((r) => [r.action, r.completed]));

    // D-028: every upsert runs inside one write that re-checks the caller's
    // reach, so a reassignment between the check and the write changes 0 rows.
    const results = await writeWithinInspectionScope(
      auth.writeScope!,
      { updatedAt: new Date() },
      (tx) =>
        Promise.all(
          actions.map((item) => {
            const wasCompleted = existingMap.get(item.action) ?? false;
            const nowCompleted = item.completed ?? wasCompleted;
            const transitioningToCompleted = !wasCompleted && nowCompleted;

            return tx.makeSafeAction.upsert({
              where: {
                inspectionId_action: { inspectionId: id, action: item.action },
              },
              create: {
                inspectionId: id,
                action: item.action,
                applicable: item.applicable ?? true,
                completed: nowCompleted,
                completedAt: nowCompleted ? new Date() : null,
                completedByUserId: nowCompleted ? auth.userId : null,
                notes: item.notes ?? null,
              },
              update: {
                ...(item.applicable !== undefined && {
                  applicable: item.applicable,
                }),
                ...(item.completed !== undefined && {
                  completed: item.completed,
                  ...(transitioningToCompleted && {
                    completedAt: new Date(),
                    completedByUserId: auth.userId,
                  }),
                }),
                ...(item.notes !== undefined && { notes: item.notes }),
              },
              select: {
                id: true,
                action: true,
                applicable: true,
                completed: true,
                completedAt: true,
                notes: true,
              },
            });
          }),
        ),
    );
    if (!results) {
      return apiError(request, {
        code: "NOT_FOUND",
        message: "Inspection not found",
        status: 404,
      });
    }

    return NextResponse.json({ data: results });
  } catch (err) {
    return fromException(request, err, { stage: "make-safe-patch" });
  }
}
