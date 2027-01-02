/**
 * POST /api/inspections/[id]/assessments/[type]/generate — RA-1717.
 *
 * Generates the report + scope + estimate artefact set for the given
 * inspection under the named assessment domain (WATER for V1; MOULD,
 * BIOHAZARD, FIRE_SMOKE, HVAC, STORM, AUSTRALIAN_COMPLIANCE follow
 * by adding plug-ins in lib/assessments/domains/*).
 *
 * Tenancy: assertInspectionTenancy — owner OR active workspace member.
 * Prices (RA-8675): the answer carries the priced estimate, so every answer
 * (POST, pilot replay, GET) goes out through moneySafe. A technician keeps
 * the report, scope and citations and receives no price. The stored row and
 * the pilot receipt are never changed: the receipt hashes the full answer.
 * Rate-limit: 10 generations per minute per user (AI-bound domains will
 * also hit the workspace AI budget guard from RA-1707 in their plug-in).
 *
 * GET /api/inspections/[id]/assessments/[type]/generate returns the most
 * recent persisted AssessmentGeneration row (or 404).
 */

import { NextRequest, NextResponse } from "next/server";
import { createHash } from "node:crypto";
import { getServerSession } from "next-auth";
import { authOptions } from "@/lib/auth";
import { applyRateLimit } from "@/lib/rate-limiter";
import { validateCsrf } from "@/lib/csrf";
import { prisma } from "@/lib/prisma";
import {
  assertInspectionReadable,
  assertInspectionTenancy,
} from "@/lib/auth/assert-tenancy";
import { moneySafe } from "@/lib/auth/redact-money";
import { generateAssessment } from "@/lib/assessments/generate";
import { isRegisteredDomain, listDomainKeys } from "@/lib/assessments/registry";
import { getWorkspaceForUser } from "@/lib/workspace/provider-connections";
import { requireActiveSubscription } from "@/lib/billing/subscription-gate";
import type { AssessmentDomain } from "@/lib/assessments/types";
import { apiError, fromException } from "@/lib/api-errors";
import {
  claimPilotGeneration,
  currentPilotReservation,
  finalizePilotGeneration,
  keepPilotGenerationCost,
  linkPilotGeneration,
  markPilotGenerationUnresolved,
  PilotContractError,
  releasePilotGeneration,
  requireOpenPilotGeneration,
  requirePilotWorkspace,
  withPilotWorkspaceProviderAuthority,
} from "@/lib/pilot-tester/budget-contract";
import { getIdempotencyKey } from "@/lib/idempotency";
import { requireAiTaskPolicy } from "@/lib/ai/task-policy";

export async function POST(
  request: NextRequest,
  { params }: { params: Promise<{ id: string; type: string }> },
) {
  const csrfError = validateCsrf(request);
  if (csrfError) return csrfError;

  const session = await getServerSession(authOptions);
  if (!session?.user?.id) {
    return apiError(request, {
      code: "UNAUTHORIZED",
      message: "Unauthorized",
      status: 401,
    });
  }
  const userId = session.user.id;

  // RA rule 5 — subscription gate before any AI-bound work. generateAssessment
  // can invoke Anthropic (enhanceWithAi prose pass, AI-based MOULD/BIOHAZARD/
  // FIRE_SMOKE plug-ins); CANCELED/PAST_DUE/EXPIRED users must be blocked at 402
  // before that spend. Mirrors the report-generation routes.
  const gateErr = await requireActiveSubscription(userId);
  if (gateErr) return gateErr;

  const rateLimited = await applyRateLimit(request, {
    maxRequests: 10,
    windowMs: 60 * 1000,
    prefix: "assessments:generate",
    key: userId,
    failClosedOnUpstashError: true, // RA-6940 — fail closed on limiter-store outage
  });
  if (rateLimited) return rateLimited;

  try {
    const { id: inspectionId, type } = await params;

    if (!isRegisteredDomain(type)) {
      return apiError(request, {
        code: "VALIDATION",
        message: `Unknown assessment domain "${type}". Registered: ${listDomainKeys().join(", ")}`,
        status: 400,
      });
    }

    const tenancy = await assertInspectionTenancy(session, inspectionId);
    if (!tenancy.ok) {
      return NextResponse.json(
        { error: tenancy.reason },
        { status: tenancy.status },
      );
    }

    // Optional domain-specific payload (e.g. MOULD reads `condition`,
    // `ambientRelativeHumidity` from this). WATER ignores. Empty body
    // is fine — plug-ins handle missing fields per their own contract.
    // Special meta key `enhanceWithAi:true` toggles the prose rewrite
    // pass; it's stripped from the domain options before dispatch.
    let options: Record<string, unknown> | null = null;
    let enhanceWithAi = false;
    try {
      const text = await request.text();
      if (text.trim().length > 0) {
        const parsed = JSON.parse(text);
        if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
          const obj = parsed as Record<string, unknown>;
          if (typeof obj.enhanceWithAi === "boolean") {
            enhanceWithAi = obj.enhanceWithAi;
          }
          const { enhanceWithAi: _omit, ...domainOptions } = obj;
          void _omit;
          if (Object.keys(domainOptions).length > 0) {
            options = domainOptions;
          }
        }
      }
    } catch {
      return apiError(request, {
        code: "VALIDATION",
        message: "Invalid JSON body",
        status: 400,
      });
    }

    // The inspection's workspace, not the user's first/default workspace, owns
    // accounting. Falling back to the user's workspace is only for legacy
    // inspection rows that pre-date workspace scoping and cannot pilot-bind.
    const inspectionWorkspaceId = tenancy.data.workspaceId;
    const workspace = inspectionWorkspaceId
      ? { id: inspectionWorkspaceId }
      : await getWorkspaceForUser(userId);
    const pilotRunId = request.headers.get("x-pilot-tester-run-id");
    let pilotReservation: { id: string } | null = null;
    if (pilotRunId) {
      if (!inspectionWorkspaceId) {
        return apiError(request, {
          code: "PRECONDITION_FAILED",
          message: "Pilot assessment generation requires a workspace-scoped inspection",
          status: 412,
        });
      }
      try {
        await requirePilotWorkspace(userId, inspectionWorkspaceId);
      } catch (error) {
        if (error instanceof PilotContractError) {
          return apiError(request, {
            code: "PRECONDITION_FAILED",
            message: "Pilot assessment generation requires the inspection workspace to be a pilot sandbox",
            status: 412,
          });
        }
        throw error;
      }
      pilotReservation = await currentPilotReservation(inspectionWorkspaceId, pilotRunId);
      if (!pilotReservation) {
        return apiError(request, {
          code: "PRECONDITION_FAILED",
          message: "Active pilot budget reservation not found for this inspection workspace",
          status: 412,
        });
      }
    }

    let pilotClaim: { receiptId: string; authorisedMaxCostUsd: number } | null = null;
    if (pilotReservation) {
      const idempotency = getIdempotencyKey(request);
      if (!idempotency.ok || !idempotency.key) return apiError(request, {
        code: "VALIDATION", message: idempotency.ok ? "Idempotency-Key is required for pilot generation" : idempotency.reason, status: 400,
      });
      const inputSha256 = createHash("sha256").update(JSON.stringify({ inspectionId, type, options, enhanceWithAi })).digest("hex");
      const policy = requireAiTaskPolicy("report_drafting");
      const claimed = await claimPilotGeneration({
        actorUserId: userId, workspaceId: inspectionWorkspaceId!, reservationId: pilotReservation.id,
        inspectionId, assessmentType: type, inputSha256, idempotencyKey: idempotency.key,
        authorisedMaxCostUsd: policy.maxEstimatedCostUsd,
      });
      if (claimed.kind === "replay") {
        return NextResponse.json(await moneySafe(session, claimed.response));
      }
      pilotClaim = claimed;
    }

    const claim = pilotClaim && { receiptId: pilotClaim.receiptId, workspaceId: inspectionWorkspaceId! };
    // Until a request may have reached the provider, a failure gives the claim
    // back. After that the claim ends with the charge, or keeps its hold while
    // the charge is unknown.
    let requestMayBeSent = false;
    let cost: { costUsd: number; uncertainUsd: number } | undefined;
    const endUnfinishedClaim = async (errorMessage: string) => {
      if (!claim) return;
      try {
        if (requestMayBeSent) await markPilotGenerationUnresolved({ ...claim, errorMessage, ...cost });
        else await releasePilotGeneration(claim);
      } catch (error) {
        // The claim still holds its maximum. What went wrong first is reported.
        console.error("[assessments.generate] pilot claim was not ended", error);
      }
    };

    let result: Awaited<ReturnType<typeof generateAssessment>>;
    try {
      result = await generateAssessment({
        inspectionId,
        domain: type as AssessmentDomain,
        workspaceId: workspace?.id ?? null,
        userId,
        options,
        enhanceWithAi,
        pilotBudgetReservationId: pilotReservation?.id ?? null,
        pilot: claim
          ? {
              withAuthority: (operation) =>
                withPilotWorkspaceProviderAuthority(userId, inspectionWorkspaceId!, operation),
              beforeRequest: (tx) => requireOpenPilotGeneration(tx, claim),
              requestStarting: () => {
                requestMayBeSent = true;
              },
              costKnown: async (tx, costUsd, uncertainUsd) => {
                cost = { costUsd, uncertainUsd };
                await keepPilotGenerationCost(tx, { receiptId: claim.receiptId, ...cost });
              },
              onSave: (tx, assessmentGenerationId) =>
                linkPilotGeneration(tx, { ...claim, assessmentGenerationId }),
            }
          : undefined,
      });
    } catch (error) {
      await endUnfinishedClaim("Pilot assessment generation provider outcome is unresolved");
      throw error;
    }

    if (!result.ok) {
      await endUnfinishedClaim(`Pilot assessment generation failed before terminal cost evidence: ${result.code}`);
      return NextResponse.json(
        {
          error:
            result.status >= 500 ? "Internal server error" : result.message,
          code: result.code,
        },
        { status: result.status },
      );
    }

    const response = {
      assessmentGenerationId: result.persistedId,
      ...result.result,
    };
    if (claim && cost?.uncertainUsd) {
      // Saved, but what a request cost is unknown. An estimate is not a final
      // charge, so the claim waits to be settled like any other unknown one.
      await endUnfinishedClaim("Pilot assessment was saved, but the cost of a request is unknown");
    } else if (pilotClaim && pilotReservation) {
      try {
        await finalizePilotGeneration({
          receiptId: pilotClaim.receiptId, workspaceId: inspectionWorkspaceId!, reservationId: pilotReservation.id,
          assessmentGenerationId: result.persistedId, costUsd: Number(result.result.meta.costEstimateUsd ?? 0), response,
        });
      } catch (error) {
        // It is saved, so the claim stays. With nothing sent it cost nothing.
        if (!requestMayBeSent) cost = { costUsd: 0, uncertainUsd: 0 };
        requestMayBeSent = true;
        await endUnfinishedClaim("Pilot assessment generation could not be completed");
        throw error;
      }
    }
    return NextResponse.json(await moneySafe(session, response));
  } catch (err) {
    // Such as a repeat of a request that is still running.
    if (err instanceof PilotContractError && err.status < 500) {
      return apiError(request, {
        code: err.status === 400 ? "VALIDATION" : err.status === 404 ? "NOT_FOUND" : "CONFLICT",
        message: err.message,
        status: err.status,
      });
    }
    return fromException(request, err, { stage: "assessments:generate" });
  }
}

export async function GET(
  _request: NextRequest,
  { params }: { params: Promise<{ id: string; type: string }> },
) {
  const session = await getServerSession(authOptions);
  if (!session?.user?.id) {
    return apiError(_request, {
      code: "UNAUTHORIZED",
      message: "Unauthorized",
      status: 401,
    });
  }

  try {
    const { id: inspectionId, type } = await params;
    if (!isRegisteredDomain(type)) {
      return apiError(_request, {
        code: "VALIDATION",
        message: `Unknown assessment domain "${type}"`,
        status: 400,
      });
    }

    const tenancy = await assertInspectionReadable(session, inspectionId);
    if (!tenancy.ok) {
      return NextResponse.json(
        { error: tenancy.reason },
        { status: tenancy.status },
      );
    }

    const latest = await prisma.assessmentGeneration.findFirst({
      where: { inspectionId, assessmentType: type },
      orderBy: { generatedAt: "desc" },
    });
    if (!latest) {
      return apiError(_request, {
        code: "NOT_FOUND",
        message: "No generation persisted yet for this assessment",
        status: 404,
      });
    }
    return NextResponse.json(await moneySafe(session, latest));
  } catch (err) {
    return fromException(_request, err, { stage: "assessments:generate:get" });
  }
}
