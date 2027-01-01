/**
 * POST /api/inspections/[id]/group-readings
 * PATCH /api/inspections/[id]/group-readings
 *
 * RA-1196 — AI auto-grouping of moisture readings into affected areas.
 *
 * POST: uses Claude Haiku to cluster this inspection's moisture readings
 *       into affected-area groups (fuzzy name match, e.g.
 *       "Master Bed wall" + "Master Bedroom floor" -> same group).
 *       Returns a preview payload. Writes NOTHING — user approves in UI.
 *
 * PATCH: bulk-applies reviewed groups to MoistureReading.affectedArea.
 *
 * Rules:
 *  - getServerSession required (CLAUDE.md rule 1)
 *  - Subscription gate allowlist: TRIAL / ACTIVE / LIFETIME (rule 8)
 *  - Rate limit: 10/min/user (ticket)
 *  - Anthropic key via resolveWorkspaceAiKey(userId, "ANTHROPIC") (RA-6960) —
 *    the workspace's own BYOK key, never the platform ANTHROPIC_API_KEY
 *  - IICRC S500:2021 §6 (structural drying chambers) cited in prompt
 */

import { NextRequest, NextResponse } from "next/server";
import { notifyClientDryingChange } from "@/lib/pulse/notify-client-change";
import { getServerSession } from "next-auth";
import { authOptions } from "@/lib/auth";
import { prisma } from "@/lib/prisma";
import { assertInspectionAssignedWrite, writeWithinInspectionScope } from "@/lib/auth/assert-tenancy";
import { ownRecords } from "@/lib/auth/own-records";
import { holdDryingReadings } from "@/lib/drying-goal/evidence";
import { applyRateLimit } from "@/lib/rate-limiter";
import { groupFigures } from "@/lib/moisture/scale-averages";
import {
  groupReadings,
  type GroupReadingsResult,
} from "@/lib/services/ai/group-readings";
import { isMoistureContentUnit } from "@/lib/moisture/units";
import {
  resolveWorkspaceAiKey,
  NoWorkspaceKeyError,
} from "@/lib/ai/resolve-workspace-ai-key";
import { apiError, fromException } from "@/lib/api-errors";
import { hasActiveSubscription } from "@/lib/billing/subscription-gate";

type GroupResponse = GroupReadingsResult;

export async function POST(
  request: NextRequest,
  context: { params: Promise<{ id: string }> },
) {
  try {
    const session = await getServerSession(authOptions);
    if (!session?.user?.id) {
      return apiError(request, {
        code: "UNAUTHORIZED",
        message: "Unauthorized",
        status: 401,
      });
    }
    const userId = session.user.id;

    const rateLimited = await applyRateLimit(request, {
      windowMs: 60 * 1000,
      maxRequests: 10,
      prefix: "group-readings",
      key: userId,
    });
    if (rateLimited) return rateLimited;

    // RA-7893: an invited technician uses the business owner's plan; an
    // unknown user reads as no plan.
    if (!(await hasActiveSubscription(userId))) {
      return apiError(request, {
        code: "PAYMENT_REQUIRED",
        message: "Active subscription required",
        status: 402,
      });
    }

    const { id: inspectionId } = await context.params;

    const inspection = await prisma.inspection.findFirst({
      where: { id: inspectionId, ...(await ownRecords(userId)) },
      select: { id: true },
    });
    if (!inspection) {
      return apiError(request, {
        code: "NOT_FOUND",
        message: "Inspection not found",
        status: 404,
      });
    }

    // References, withdrawn readings, humidity and temperature say nothing
    // about which areas are wet.
    const rows = await prisma.moistureReading.findMany({
      // Left out here, not after `take`, or they could crowd out every reading.
      where: {
        inspectionId,
        isBaseline: false,
        invalidatedAt: null,
        OR: [{ unit: null }, { unit: { notIn: ["RH", "CELSIUS"] } }],
      },
      select: {
        id: true,
        location: true,
        surfaceType: true,
        moistureLevel: true,
        depth: true,
        unit: true,
      },
      orderBy: { recordedAt: "asc" },
      take: 500,
    });
    const readings = rows.filter((r) => isMoistureContentUnit(r.unit));

    if (readings.length === 0) {
      return NextResponse.json({
        groups: [],
        unsortedReadingIds: [],
      } satisfies GroupResponse);
    }

    // Short-circuit trivially small sets — one group, no AI call needed.
    if (readings.length === 1) {
      const r = readings[0];
      return NextResponse.json({
        groups: [
          {
            name: r.location,
            locations: [r.location],
            readingIds: [r.id],
            ...groupFigures([r]),
          },
        ],
        unsortedReadingIds: [],
      } satisfies GroupResponse);
    }

    // RA-6960 (BYOK, P1) — resolve the workspace's own Anthropic key and pass it
    // through to groupReadings; never spend the platform ANTHROPIC_API_KEY. On
    // no key, return the 402 NoWorkspaceKeyError shape (sibling classify
    // pattern). Resolved after the 0/1-reading short-circuits above, which make
    // no AI call and so need no key.
    let anthropicApiKey: string;
    try {
      anthropicApiKey = (await resolveWorkspaceAiKey(userId, "ANTHROPIC"))
        .apiKey;
    } catch (err) {
      if (err instanceof NoWorkspaceKeyError) {
        return apiError(request, {
          code: "PAYMENT_REQUIRED",
          message: err.message,
          status: 402,
        });
      }
      throw err;
    }

    const result = await groupReadings({
      userId,
      apiKey: anthropicApiKey,
      payload: { readings },
    });

    if (!result.ok) {
      console.error("[InspectionsGroupReadings]", {
        inspectionId,
        userId,
        reason: result.reason,
        detail: result.detail,
      });
      const status =
        result.reason === "KEY_MISSING"
          ? 402
          : result.reason === "RATE_LIMITED"
            ? 429
            : result.reason === "MODEL_OVERLOADED"
              ? 503
              : result.reason === "PARSE_FAILED"
                ? 502
                : 500;
      const headers: Record<string, string> =
        result.retryAfterMs != null
          ? { "Retry-After": String(Math.ceil(result.retryAfterMs / 1000)) }
          : {};
      return NextResponse.json(
        { error: result.reason },
        { status, headers },
      );
    }

    return NextResponse.json(result.data satisfies GroupResponse);
  } catch (error) {
    return fromException(request, error, { stage: "group-readings-post" });
  }
}

/**
 * PATCH — apply user-approved groups to MoistureReading.affectedArea.
 *
 * Body: {
 *   assignments: Array<{ name: string; readingIds: string[] }>,
 *   clearUnlisted?: boolean  // default false
 * }
 */
export async function PATCH(
  request: NextRequest,
  context: { params: Promise<{ id: string }> },
) {
  try {
    const session = await getServerSession(authOptions);
    if (!session?.user?.id) {
      return apiError(request, {
        code: "UNAUTHORIZED",
        message: "Unauthorized",
        status: 401,
      });
    }
    const userId = session.user.id;

    const rateLimited = await applyRateLimit(request, {
      windowMs: 60 * 1000,
      maxRequests: 10,
      prefix: "group-readings-patch",
      key: userId,
    });
    if (rateLimited) return rateLimited;

    const { id: inspectionId } = await context.params;

    // D-028: the owner's reach, plus the technician assigned to the job.
    const tenancy = await assertInspectionAssignedWrite(session, inspectionId);
    if (!tenancy.ok) {
      return apiError(request, {
        code: "NOT_FOUND",
        message: "Inspection not found",
        status: 404,
      });
    }
    const inspection = await prisma.inspection.findFirst({
      where: tenancy.data.inspectionManyWhere,
      select: { id: true },
    });
    if (!inspection) {
      return apiError(request, {
        code: "NOT_FOUND",
        message: "Inspection not found",
        status: 404,
      });
    }

    let body: { assignments?: unknown; clearUnlisted?: unknown } | null;
    try {
      body = await request.json();
    } catch {
      return apiError(request, {
        code: "VALIDATION",
        message: "Invalid JSON body",
        status: 400,
      });
    }

    const assignments = Array.isArray(body?.assignments) ? (body.assignments as unknown[]) : [];
    if (assignments.length === 0) {
      return apiError(request, {
        code: "VALIDATION",
        message: "assignments array is required",
        status: 400,
      });
    }

    const touchedIds = new Set<string>();
    type Op = { name: string; ids: string[] };
    const ops: Op[] = [];
    // One bad group refuses the lot: skipping it would also let clearUnlisted
    // wipe the labels of the readings it meant to name.
    for (const a of assignments) {
      const { name: rawName, readingIds } = (a ?? {}) as { name?: unknown; readingIds?: unknown };
      const name = typeof rawName === "string" ? rawName.trim().slice(0, 200) : "";
      const ids = Array.isArray(readingIds) ? [...new Set(readingIds as unknown[])] : [];
      const valid = ids.filter((id): id is string => typeof id === "string" && id.length > 0);
      if (!name || valid.length === 0 || valid.length !== ids.length) {
        return apiError(request, {
          code: "VALIDATION",
          message: "Every group needs a name and at least one reading",
          status: 400,
        });
      }
      if (valid.some((id) => touchedIds.has(id))) {
        return apiError(request, {
          code: "VALIDATION",
          message: "A reading can only be in one group",
          status: 400,
        });
      }
      valid.forEach((id) => touchedIds.add(id));
      ops.push({ name, ids: valid });
    }

    // updateMany with inspectionId guard prevents cross-inspection IDOR.
    // The job lock is claimed with the caller's scope, so reach lost since the
    // check above writes nothing.
    const result = await writeWithinInspectionScope(tenancy.data.inspectionManyWhere, { updatedAt: new Date() }, async (tx) => {
      // A reading deleted or withdrawn since the preview: apply none of it, or
      // clearUnlisted would wipe labels for a group that no longer stands.
      const standing = await tx.moistureReading.count({
        where: {
          id: { in: [...touchedIds] },
          inspectionId,
          invalidatedAt: null,
          ...(tenancy.data.childInspectionFilter && {
            inspection: tenancy.data.childInspectionFilter,
          }),
        },
      });
      if (standing !== touchedIds.size) return "changed" as const;
      let updated = 0;
      for (const op of ops) {
        const r = await (tx.moistureReading.updateMany as any)({
          where: {
            id: { in: op.ids },
            inspectionId,
            ...(tenancy.data.childInspectionFilter && {
              inspection: tenancy.data.childInspectionFilter,
            }),
          },
          data: { affectedArea: op.name },
        });
        updated += r.count;
      }
      let cleared = 0;
      if (body?.clearUnlisted === true) {
        const r = await (tx.moistureReading.updateMany as any)({
          where: {
            inspectionId,
            ...(tenancy.data.childInspectionFilter && {
              inspection: tenancy.data.childInspectionFilter,
            }),
            id: { notIn: Array.from(touchedIds) },
            NOT: { affectedArea: null },
          },
          data: { affectedArea: null },
        });
        cleared = r.count;
      }
      return { updated, cleared };
    }, {
      // The same lock, in the same order, as the drying sign-off. Taken in the
      // order the groups arrive, the two could each wait on the other.
      lockFirst: (tx) => holdDryingReadings(tx, inspectionId),
    });
    if (!result) {
      return apiError(request, {
        code: "NOT_FOUND",
        message: "Inspection not found",
        status: 404,
      });
    }
    if (result === "changed") {
      return apiError(request, {
        code: "CONFLICT",
        message: "Some of these readings have been removed. Group the readings again.",
        status: 409,
      });
    }

    await prisma.auditLog
      .create({
        data: {
          inspectionId,
          action: "Moisture readings grouped",
          entityType: "MoistureReading",
          entityId: inspectionId,
          userId,
          changes: JSON.stringify({
            groupCount: ops.length,
            updated: result.updated,
            cleared: result.cleared,
          }),
        },
      })
      .catch((e) => console.warn("[group-readings] audit failed:", e));

    void notifyClientDryingChange(inspectionId);

    return NextResponse.json({
      updated: result.updated,
      cleared: result.cleared,
      groupCount: ops.length,
    });
  } catch (error) {
    return fromException(request, error, { stage: "group-readings-patch" });
  }
}
