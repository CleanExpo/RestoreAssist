/**
 * Sprint G: Workflow API — GET/PATCH for guided capture workflow
 * GET  /api/inspections/[id]/workflow — Load or initialize workflow for inspection
 * PATCH /api/inspections/[id]/workflow — Update step status, skip with reason
 */

import { NextRequest, NextResponse } from "next/server";
import { getServerSession } from "next-auth";
import { authOptions } from "@/lib/auth";
import { prisma } from "@/lib/prisma";
import { getWorkflowTemplate, buildWorkflowStepsData } from "@/lib/evidence";
import type { JobType } from "@/lib/evidence";
import { apiError, fromException } from "@/lib/api-errors";
import { bodyField, requiredIdentifier } from "@/lib/request-identifier";
import { countableEvidence } from "@/lib/evidence/countable-evidence";
import {
  assertInspectionAssignedWrite,
  assertInspectionReadable,
} from "@/lib/auth/assert-tenancy";
import {
  buildStepStandardsGuide,
  type StepStandardsGuide,
} from "@/lib/evidence/workflow-definitions";
import { resolveJobJurisdiction } from "@/lib/documents/job-jurisdiction";

/**
 * RA-9007: the live step wording, edition-correct citations and advisory
 * stage checks for this job, keyed by stepKey. Read-only and advisory: it
 * changes no step row and nothing that blocks submission. The edition
 * follows the job's country; with no country recorded it is left out.
 * Any failure here returns null and the page keeps the stored step text.
 */
async function loadStandardsGuide(
  inspectionId: string,
  jobType: string,
): Promise<Record<string, StepStandardsGuide> | null> {
  try {
    const inspection = await prisma.inspection.findFirst({
      where: { id: inspectionId },
      select: { propertyCountry: true },
    });
    const { jurisdiction } = resolveJobJurisdiction({
      inspectionPropertyCountry: inspection?.propertyCountry ?? null,
    });
    const standardsJurisdiction =
      jurisdiction === null ? null : jurisdiction === "NZ" ? "NZ" : "AU";
    return buildStepStandardsGuide(jobType, standardsJurisdiction);
  } catch (err) {
    // RA-9008: the page still works without the guide, so this stays a
    // warning, but a whole job type's checks now hang off it: say so.
    console.warn("[workflow-guide] standards guide failed", {
      inspectionId,
      jobType,
      err,
    });
    return null;
  }
}

// RA-7721 / D6: keep the apiError envelope for tenancy refusals.
function tenancyError(
  request: NextRequest,
  tenancy: { status: 401 | 403 | 404; reason: string },
) {
  const code =
    tenancy.status === 401
      ? "UNAUTHORIZED"
      : tenancy.status === 403
        ? "FORBIDDEN"
        : "NOT_FOUND";
  return apiError(request, { code, message: tenancy.reason, status: tenancy.status });
}

/**
 * RA-8407 item 3: read the JSON body inside the handler's error handling.
 * `request.json()` used to sit outside the try block, so a malformed body (or
 * the literal `null`) escaped as an unformatted server error instead of a 400
 * the client can act on. Returns null when the body is not a JSON object.
 */
async function readJsonObject(
  request: NextRequest,
): Promise<Record<string, unknown> | null> {
  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return null;
  }
  return body !== null && typeof body === "object" && !Array.isArray(body)
    ? (body as Record<string, unknown>)
    : null;
}

function invalidBody(request: NextRequest) {
  return apiError(request, {
    code: "VALIDATION",
    message: "Request body must be a JSON object",
    status: 400,
  });
}

export async function GET(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> },
) {
  const session = await getServerSession(authOptions);
  if (!session?.user?.id) {
    return apiError(request, { code: "UNAUTHORIZED", message: "Unauthorized", status: 401 });
  }

  const { id: inspectionId } = await params;

  try {
    // RA-7721: read-only, so the organisation's read reach (the assigned
    // technician included) — the same gate as GET /api/inspections/[id].
    const tenancy = await assertInspectionReadable(session, inspectionId);
    if (!tenancy.ok) return tenancyError(request, tenancy);

    // Check for existing workflow
    let workflow = await prisma.inspectionWorkflow.findUnique({
      where: { inspectionId },
      include: {
        steps: { orderBy: { stepOrder: "asc" } },
      },
    });

    if (!workflow) {
      // Return null — workflow hasn't been initialized yet
      return NextResponse.json({ workflow: null });
    }

    // Load evidence items for this inspection (grouped by step)
    // RA-8388: the capture page counts step progress from this list, so it
    // holds only evidence that counts. A retired reading's record stays in
    // the database and on the evidence list; it is left out here.
    const evidenceItems = await prisma.evidenceItem.findMany({
      where: countableEvidence({ inspectionId }),
      orderBy: { capturedAt: "desc" },
      take: 500,
    });

    // Load exception reasons
    const exceptions = await prisma.exceptionReason.findMany({
      where: { evidenceItem: { inspectionId } },
      take: 500,
    });

    return NextResponse.json({
      workflow: {
        ...workflow,
        evidenceItems,
        exceptions,
        standardsGuide: await loadStandardsGuide(inspectionId, workflow.jobType),
      },
    });
  } catch (error) {
    return fromException(request, error, { stage: "load" });
  }
}

export async function POST(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> },
) {
  const session = await getServerSession(authOptions);
  if (!session?.user?.id) {
    return apiError(request, { code: "UNAUTHORIZED", message: "Unauthorized", status: 401 });
  }

  const { id: inspectionId } = await params;

  try {
    const body = await readJsonObject(request);
    if (body === null) return invalidBody(request);
    const { jobType, experienceLevel = "APPRENTICE" } = body as {
      jobType: string;
      experienceLevel?: string;
    };

    // RA-7721: starting the workflow fixes the job type for everyone (one row
    // per job), so it is a write: the owner's reach or the assigned technician.
    const tenancy = await assertInspectionAssignedWrite(session, inspectionId);
    if (!tenancy.ok) return tenancyError(request, tenancy);

    // Validate job type
    const template = getWorkflowTemplate(jobType as JobType);

    // Create workflow + steps in a transaction
    const workflow = await prisma.$transaction(async (tx) => {
      // RA-7721: claim the job through the caller's write filter FIRST, so a
      // reassignment after the check above matches 0 rows and nothing is
      // created. The row lock also holds a concurrent reassignment until
      // this transaction commits.
      const claimed = await tx.inspection.updateMany({
        where: tenancy.data.inspectionManyWhere,
        data: { updatedAt: new Date() },
      });
      if (claimed.count === 0) return null;

      const wf = await tx.inspectionWorkflow.create({
        data: {
          inspectionId,
          jobType,
          experienceLevel,
          currentStepOrder: 0,
          totalSteps: template.steps.length,
          completedSteps: 0,
          skippedSteps: 0,
        },
      });

      const stepsData = buildWorkflowStepsData(wf.id, jobType as JobType);
      for (const step of stepsData) {
        await tx.workflowStep.create({
          data: {
            ...step,
            createdAt: new Date(),
          },
        });
      }

      return await tx.inspectionWorkflow.findUnique({
        where: { id: wf.id },
        include: {
        steps: {
          orderBy: { stepOrder: "asc" },
          select: {
            id: true,
            workflowId: true,
            stepOrder: true,
            stepKey: true,
            stepTitle: true,
            stepDescription: true,
            stepDescriptionShort: true,
            requiredEvidenceClasses: true,
            optionalEvidenceClasses: true,
            minimumEvidenceCount: true,
            isMandatory: true,
            riskTier: true,
            escalationNote: true,
            status: true,
            startedAt: true,
            completedAt: true,
            createdAt: true,
            updatedAt: true,
          },
        },
      },
      });
    });
    if (workflow === null) {
      return tenancyError(request, { status: 404, reason: "Inspection not found" });
    }

    return NextResponse.json(
      {
        workflow: {
          ...workflow,
          standardsGuide: await loadStandardsGuide(inspectionId, workflow.jobType),
        },
      },
      { status: 201 },
    );
  } catch (error) {
    return fromException(request, error, { stage: "create" });
  }
}

export async function PATCH(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> },
) {
  const session = await getServerSession(authOptions);
  if (!session?.user?.id) {
    return apiError(request, { code: "UNAUTHORIZED", message: "Unauthorized", status: 401 });
  }

  const { id: inspectionId } = await params;

  try {
    const body = await readJsonObject(request);
    if (body === null) return invalidBody(request);
    const { status, skipReason: _skipReason, skipNotes: _skipNotes } = body as {
      status: "IN_PROGRESS" | "COMPLETED" | "SKIPPED" | "BLOCKED";
      skipReason?: string;
      skipNotes?: string;
    };
    // RA-8388 review round 2. Prisma ignores a filter whose value is
    // `undefined`, so without a `stepId` the scoped `updateMany` below matched
    // every step of the workflow. One step is named, in text, or nothing is
    // written.
    const stepId = requiredIdentifier(bodyField(body, "stepId"));
    if (stepId === null) {
      return apiError(request, {
        code: "VALIDATION",
        message: "stepId is required",
        status: 400,
      });
    }

    // RA-7721: the owner's reach or the assigned technician.
    const tenancy = await assertInspectionAssignedWrite(session, inspectionId);
    if (!tenancy.ok) return tenancyError(request, tenancy);
    const { childInspectionFilter } = tenancy.data;

    const workflow = await prisma.inspectionWorkflow.findUnique({
      where: { inspectionId },
      include: {
        steps: {
          orderBy: { stepOrder: "asc" },
          select: {
            id: true,
            workflowId: true,
            stepOrder: true,
            stepKey: true,
            stepTitle: true,
            stepDescription: true,
            stepDescriptionShort: true,
            requiredEvidenceClasses: true,
            optionalEvidenceClasses: true,
            minimumEvidenceCount: true,
            isMandatory: true,
            riskTier: true,
            escalationNote: true,
            status: true,
            startedAt: true,
            completedAt: true,
            createdAt: true,
            updatedAt: true,
          },
        },
      },
    });
    if (!workflow) {
      return apiError(request, { code: "NOT_FOUND", message: "Workflow not found", status: 404 });
    }

    // Update step status. RA-6800: scope the write to the workflow we just
    // verified as owned by the caller's inspection, so a client-supplied
    // stepId cannot flip a step belonging to another tenant's workflow.
    // RA-7721 / D5: also re-assert the caller's scope inside the write, so a
    // reassignment between the check and this statement matches 0 rows.
    const stepUpdate = await prisma.workflowStep.updateMany({
      where: {
        id: stepId,
        workflowId: workflow.id,
        ...(childInspectionFilter && {
          workflow: { inspection: childInspectionFilter },
        }),
      },
      data: { status, updatedAt: new Date() },
    });
    if (stepUpdate.count === 0) {
      return apiError(request, { code: "NOT_FOUND", message: "Workflow step not found", status: 404 });
    }

    // Recalculate workflow totals
    const allSteps = await prisma.workflowStep.findMany({
      where: { workflowId: workflow.id },
      orderBy: { stepOrder: "asc" },
      take: 100,
    });

    const completedSteps = allSteps.filter(
      (s) => s.status === "COMPLETED",
    ).length;
    const skippedSteps = allSteps.filter((s) => s.status === "SKIPPED").length;

    // Find next incomplete step for currentStepOrder
    const nextIncomplete = allSteps.find(
      (s) => s.status === "NOT_STARTED" || s.status === "IN_PROGRESS",
    );

    // Calculate submission readiness
    const mandatorySteps = allSteps.filter((s) => s.isMandatory);
    const mandatoryDone = mandatorySteps.every(
      (s) => s.status === "COMPLETED" || s.status === "SKIPPED",
    );

    // Calculate submission score (0-100)
    const totalWeight = allSteps.length;
    const completedWeight = completedSteps + skippedSteps * 0.5;
    const submissionScore = Math.round((completedWeight / totalWeight) * 100);

    await prisma.inspectionWorkflow.update({
      where: { id: workflow.id },
      data: {
        completedSteps,
        skippedSteps,
        currentStepOrder: nextIncomplete?.stepOrder ?? workflow.totalSteps,
        isReadyToSubmit: mandatoryDone,
        submissionScore,
        updatedAt: new Date(),
      },
    });

    // Reload full workflow
    const updated = await prisma.inspectionWorkflow.findUnique({
      where: { id: workflow.id },
      include: {
        steps: {
          orderBy: { stepOrder: "asc" },
          select: {
            id: true,
            workflowId: true,
            stepOrder: true,
            stepKey: true,
            stepTitle: true,
            stepDescription: true,
            stepDescriptionShort: true,
            requiredEvidenceClasses: true,
            optionalEvidenceClasses: true,
            minimumEvidenceCount: true,
            isMandatory: true,
            riskTier: true,
            escalationNote: true,
            status: true,
            startedAt: true,
            completedAt: true,
            createdAt: true,
            updatedAt: true,
          },
        },
      },
    });

    return NextResponse.json({
      workflow: updated && {
        ...updated,
        standardsGuide: await loadStandardsGuide(inspectionId, updated.jobType),
      },
    });
  } catch (error) {
    return fromException(request, error, { stage: "update" });
  }
}
