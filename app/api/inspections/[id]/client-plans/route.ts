/**
 * Homeowner-supplied floor plans for a job (address to layout, 17/12/2026).
 *
 * GET  — plans the homeowner uploaded through the portal, with their consent.
 * POST — { submissionId, floorNumber, holdsRights, compliesWithSourceTerms }
 *        use one as this floor's reference underlay. The homeowner's consent
 *        is carried into the underlay's custody record; staff still affirm
 *        the standard rights statement. Runs the same write path as a staff
 *        upload (recordUnderlayReference).
 */

import { NextRequest, NextResponse } from "next/server";
import { getServerSession } from "next-auth";
import { authOptions } from "@/lib/auth";
import {
  assertInspectionAssignedWrite,
  writeWithinInspectionScope,
  assertInspectionReadable,
} from "@/lib/auth/assert-tenancy";
import { apiError, fromException } from "@/lib/api-errors";
import { prisma } from "@/lib/prisma";
import { getSupabaseServerClient } from "@/lib/supabase-server";
import {
  buildUnderlayAttestationRecord,
  evaluateUnderlayAttestation,
} from "@/lib/sketch/underlay-attestation";
import {
  prepareUnderlayBytes,
  removeStoredUnderlay,
  storeUnderlay,
} from "@/lib/sketch/server-underlay-import";
import { recordUnderlayReference } from "@/lib/sketch/record-underlay-reference";

export const dynamic = "force-dynamic";

type Params = { params: Promise<{ id: string }> };

export async function GET(request: NextRequest, { params }: Params) {
  try {
    const session = await getServerSession(authOptions);
    if (!session?.user?.id) {
      return apiError(request, { code: "UNAUTHORIZED", message: "Unauthorized", status: 401 });
    }
    const { id } = await params;
    const tenancy = await assertInspectionReadable(session, id);
    if (!tenancy.ok) {
      return apiError(request, {
        code: tenancy.status === 404 ? "NOT_FOUND" : "FORBIDDEN",
        message: tenancy.reason ?? "Inspection not found",
        status: tenancy.status,
      });
    }
    const plans = await prisma.clientPlanSubmission.findMany({
      where: { inspectionId: tenancy.data.id },
      orderBy: { createdAt: "desc" },
      take: 20,
      select: {
        id: true,
        mimeType: true,
        sizeBytes: true,
        consentGivenByName: true,
        consentGivenAt: true,
        consentStatement: true,
        usedAt: true,
        createdAt: true,
      },
    });
    return NextResponse.json({ data: plans });
  } catch (error) {
    return fromException(request, error, { stage: "client-plans:list" });
  }
}

export async function POST(request: NextRequest, { params }: Params) {
  try {
    const session = await getServerSession(authOptions);
    if (!session?.user?.id) {
      return apiError(request, { code: "UNAUTHORIZED", message: "Unauthorized", status: 401 });
    }
    const userId = session.user.id;
    const { id } = await params;
    const tenancy = await assertInspectionAssignedWrite(session, id);
    if (!tenancy.ok) {
      return apiError(request, {
        code: tenancy.status === 404 ? "NOT_FOUND" : "FORBIDDEN",
        message: tenancy.reason ?? "Inspection not found",
        status: tenancy.status,
      });
    }

    const body = (await request.json().catch(() => null)) as Record<string, unknown> | null;
    const submissionId = typeof body?.submissionId === "string" ? body.submissionId : "";
    const floorNumber = Number(body?.floorNumber ?? 0);
    if (!submissionId || !Number.isInteger(floorNumber) || floorNumber < 0 || floorNumber > 50) {
      return apiError(request, { code: "VALIDATION", message: "submissionId and a floor number are required.", status: 400 });
    }
    const attestationInput = {
      holdsRights: body?.holdsRights === true,
      compliesWithSourceTerms: body?.compliesWithSourceTerms === true,
    };
    const attestation = evaluateUnderlayAttestation(attestationInput);
    if (!attestation.ok) {
      return apiError(request, { code: "VALIDATION", message: attestation.reason ?? "Rights attestation is incomplete.", status: 400 });
    }

    // Scoped to THIS job: a submission from another job (or business) is 404.
    const submission = await prisma.clientPlanSubmission.findFirst({
      where: { id: submissionId, inspectionId: id, inspection: tenancy.data.inspectionManyWhere },
      select: {
        id: true,
        storagePath: true,
        mimeType: true,
        consentVersion: true,
        consentStatement: true,
        consentGivenByName: true,
        consentGivenAt: true,
      },
    });
    if (!submission || !submission.consentStatement) {
      return apiError(request, { code: "NOT_FOUND", message: "That plan isn't on this job.", status: 404 });
    }

    const download = await getSupabaseServerClient()
      .storage.from("sketch-media")
      .download(submission.storagePath);
    if (download.error || !download.data) {
      return apiError(request, { code: "UPSTREAM_FAILED", message: "The plan file couldn't be read.", status: 503 });
    }
    const bytes = new Uint8Array(await download.data.arrayBuffer());
    const prepared = await prepareUnderlayBytes(bytes, submission.mimeType);
    const stored = await storeUnderlay(id, floorNumber, prepared);
    const record = buildUnderlayAttestationRecord(attestationInput, "upload");
    const now = new Date();
    const homeownerConsent = {
      clientPlanSubmissionId: submission.id,
      consentVersion: submission.consentVersion,
      consentStatement: submission.consentStatement,
      consentGivenByName: submission.consentGivenByName,
      consentGivenAt: submission.consentGivenAt.toISOString(),
    };

    let saved: { sketchId: string; referenceId: string } | null;
    try {
      saved = await writeWithinInspectionScope(
        tenancy.data.inspectionManyWhere,
        { updatedAt: now },
        async (tx) => {
          const result = await recordUnderlayReference(tx, {
            inspectionId: id,
            floorNumber,
            childInspectionFilter: tenancy.data.childInspectionFilter,
            storagePath: stored.storagePath,
            prepared,
            record,
            source: "upload",
            sourcePageUrl: null,
            sourceImageUrl: null,
            userId,
            now,
            auditChanges: {
              floorNumber,
              source: "homeowner_plan",
              contentSha256: prepared.contentSha256,
              homeownerConsent,
              exportPolicy: "reference_only_never_export",
            },
            verificationJson: { homeownerConsent },
          });
          await tx.clientPlanSubmission.update({
            where: { id: submission.id },
            data: { usedAt: now, usedByUserId: userId, underlayReferenceId: result.referenceId },
          });
          return result;
        },
      );
    } catch (error) {
      if (stored.created) await removeStoredUnderlay(stored.storagePath).catch(() => undefined);
      throw error;
    }
    if (!saved) {
      if (stored.created) await removeStoredUnderlay(stored.storagePath).catch(() => undefined);
      return apiError(request, { code: "NOT_FOUND", message: "Inspection not found", status: 404 });
    }
    return NextResponse.json(
      {
        data: {
          ...saved,
          imageUrl: stored.signedUrl,
          contentSha256: prepared.contentSha256,
          floorNumber,
        },
      },
      { status: 201 },
    );
  } catch (error) {
    return fromException(request, error, { stage: "client-plans:use" });
  }
}
