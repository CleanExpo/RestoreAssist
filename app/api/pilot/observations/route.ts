/**
 * Pilot Observation Recording
 *
 * POST /api/pilot/observations
 *   Records a new pilot measurement observation. Used by:
 *     - Technician post-use survey submissions (CLAIM-005)
 *     - Admin recording of adjuster timed sessions (CLAIM-004)
 *     - Admin recording of re-inspection events (CLAIM-003)
 *     - Admin recording of per-claim cost data (CLAIM-002)
 *
 * GET /api/pilot/observations
 *   Returns all recorded observations (admin only).
 *   Grouped by claim for quick inspection.
 *
 * CLAIM-007 (cycle time) is auto-derived from completed inspections.
 * Use GET /api/pilot/readiness to see auto-derived cycle time data.
 *
 * Authentication:
 *   - POST: any authenticated user (technician survey) or ADMIN
 *   - GET: ADMIN role only
 */

import { NextRequest, NextResponse } from "next/server";
import { getServerSession } from "next-auth";
import type { PilotObservation as PilotObservationRow } from "@prisma/client";
import { authOptions } from "@/lib/auth";
import { prisma } from "@/lib/prisma";
import {
  verifyAdminFromDb,
  verifyPlatformSupportOperator,
} from "@/lib/admin-auth";
import { apiError, fromException } from "@/lib/api-errors";
import { validateCsrf } from "@/lib/csrf";
import { eachPage } from "@/lib/db-pages";
import {
  SURVEY_DISMISSED,
  validateObservation,
  type NewPilotObservation,
  type ObservationType,
  type PilotGroup,
} from "@/lib/nir-pilot-measurement";

// ─── POST — record a new observation ─────────────────────────────────────────

export async function POST(request: NextRequest) {
  try {
    const csrfError = validateCsrf(request, { requireOrigin: true });
    if (csrfError) return csrfError;

    const session = await getServerSession(authOptions);
    if (!session?.user?.id) {
      return apiError(request, {
        code: "UNAUTHORIZED",
        message: "Unauthorized",
        status: 401,
      });
    }

    let body: {
      claimId?: string;
      observationType?: string;
      value?: number;
      group?: string;
      inspectionId?: string;
      context?: Record<string, unknown>;
      notes?: string;
    };
    try {
      const parsed: unknown = await request.json();
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
        throw new Error("not an object");
      }
      body = parsed;
    } catch {
      return apiError(request, {
        code: "VALIDATION",
        message: "Invalid JSON body",
        status: 400,
      });
    }

    const obs: NewPilotObservation = {
      claimId: body.claimId ?? "",
      observationType: (body.observationType ?? "") as ObservationType,
      value: body.value ?? NaN,
      group: (body.group ?? "nir") as PilotGroup,
      inspectionId: body.inspectionId,
      recordedByUserId: session.user.id,
      context: body.context,
      notes: body.notes,
    };

    const errors = validateObservation(obs);
    for (const field of ["inspectionId", "notes"] as const) {
      if (obs[field] != null && typeof obs[field] !== "string") {
        errors.push(`${field} must be text`);
      }
    }
    if (errors.length > 0) {
      return NextResponse.json(
        { error: "Invalid observation", details: errors },
        { status: 400 },
      );
    }

    // If inspectionId provided, verify the user can access it
    if (obs.inspectionId) {
      const inspection = await prisma.inspection.findFirst({
        where: {
          id: obs.inspectionId,
          userId: session.user.id,
        },
        select: { id: true },
      });
      if (!inspection) {
        return apiError(request, {
          code: "NOT_FOUND",
          message: "Inspection not found or not accessible",
          status: 404,
        });
      }
    }

    const record = await prisma.pilotObservation.create({
      data: {
        claimId: obs.claimId,
        observationType: obs.observationType,
        value: obs.value,
        group: obs.group ?? "nir",
        inspectionId: obs.inspectionId ?? null,
        recordedByUserId: obs.recordedByUserId,
        context: (obs.context ?? null) as any,
        notes: obs.notes ?? null,
      },
    });

    return NextResponse.json(
      {
        message: "Pilot observation recorded",
        observation: record,
      },
      { status: 201 },
    );
  } catch (error) {
    return fromException(request, error, { stage: "create" });
  }
}

// ─── GET — list all observations (admin) ──────────────────────────────────────

export async function GET(request: NextRequest) {
  try {
    const session = await getServerSession(authOptions);
    const auth = await verifyAdminFromDb(session);
    if (auth.response) return auth.response;
    // Tenant ADMIN is every self-registered owner (RA-7592). The filter below
    // starts empty, so this returns every observation on the platform —
    // including the free-text notes and the context Json, which carries
    // adjuster and company names. Platform-support staff only.
    const operator = await verifyPlatformSupportOperator(auth);
    if (operator.response) return operator.response;

    const { searchParams } = new URL(request.url);
    const claimId = searchParams.get("claimId");
    const group = searchParams.get("group");

    // A closed survey is not an observation.
    const where: Record<string, unknown> = {
      observationType: { not: SURVEY_DISMISSED },
    };
    if (claimId) where.claimId = claimId;
    if (group) where.group = group;

    const observations: PilotObservationRow[] = [];
    for await (const rows of eachPage((page) =>
      prisma.pilotObservation.findMany({ where, ...page }),
    )) {
      observations.push(...rows);
    }
    observations.sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime());

    // Group by claim for convenience
    const grouped: Record<string, typeof observations> = {};
    for (const obs of observations) {
      if (!grouped[obs.claimId]) grouped[obs.claimId] = [];
      grouped[obs.claimId].push(obs);
    }

    return NextResponse.json({
      total: observations.length,
      grouped,
      observations,
    });
  } catch (error) {
    return fromException(request, error, { stage: "list" });
  }
}
