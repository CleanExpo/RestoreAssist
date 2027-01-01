import { createHash } from "node:crypto";
import { NextRequest, NextResponse } from "next/server";
import { prisma } from "@/lib/prisma";
import { lookupPortalAccount } from "@/lib/portal/lookup-portal-account";
import { portalInspectionWhere } from "@/lib/portal/portal-inspection-scope";
import { applyRateLimit } from "@/lib/rate-limiter";
import { verifyBotId } from "@/lib/auth/botid";
import { validateCsrf } from "@/lib/csrf";
import { decodeImageDataUrl } from "@/lib/portal/image-data-url";
import { getSupabaseServerClient } from "@/lib/supabase-server";
import { apiError } from "@/lib/api-errors";
import {
  CLIENT_PLAN_CONSENT_STATEMENT,
  CLIENT_PLAN_CONSENT_VERSION,
  clientPlanStoragePath,
  evaluateClientPlanConsent,
} from "@/lib/property/client-plan";

/**
 * Homeowner floor-plan upload (address to layout, 17/12/2026).
 *
 * Token-gated public write, same defences as portal evidence: token-keyed
 * rate limit (fail-closed) → BotID → CSRF → portal-account lookup (interactive
 * links only) → explicit consent + name → magic-byte validation. The job is
 * resolved FROM THE TOKEN's client only. The plan lands in ClientPlanSubmission
 * (quarantine) in private storage; staff decide whether to use it.
 */

export const dynamic = "force-dynamic";

const MAX_PLAN_BYTES = 10 * 1024 * 1024;

export async function POST(
  request: NextRequest,
  { params }: { params: Promise<{ token: string }> },
) {
  const { token } = await params;

  const limited = await applyRateLimit(request, {
    prefix: "portal-floor-plan",
    key: token,
    windowMs: 10 * 60 * 1000,
    maxRequests: 6,
    failClosedOnUpstashError: true,
  });
  if (limited) return limited;

  const bot = await verifyBotId();
  if (!bot.ok) {
    return apiError(request, { code: "FORBIDDEN", message: "forbidden", status: 403 });
  }
  const csrf = validateCsrf(request);
  if (csrf) return csrf;

  const account = await lookupPortalAccount(token);
  if (!account || account.accessMode !== "INTERACTIVE") {
    return apiError(request, { code: "NOT_FOUND", message: "invalid_or_expired_link", status: 404 });
  }

  let body: Record<string, unknown>;
  try {
    body = ((await request.json()) ?? {}) as Record<string, unknown>;
  } catch {
    return apiError(request, { code: "VALIDATION", message: "invalid_json", status: 422 });
  }

  const consent = evaluateClientPlanConsent({ consent: body.consent, name: body.name });
  if (!consent.ok) {
    return apiError(request, { code: "VALIDATION", message: consent.reason, status: 422 });
  }

  const image = decodeImageDataUrl(body.image, MAX_PLAN_BYTES);
  if (!image) {
    return apiError(request, { code: "VALIDATION", message: "invalid_image", status: 422 });
  }

  const inspection = await prisma.inspection.findFirst({
    where: portalInspectionWhere(account),
    orderBy: { createdAt: "desc" },
    select: { id: true },
  });
  if (!inspection) {
    return apiError(request, { code: "NOT_FOUND", message: "no_claim", status: 404 });
  }

  const contentSha256 = createHash("sha256").update(image.buffer).digest("hex");
  const storagePath = clientPlanStoragePath(inspection.id, contentSha256, image.ext);
  const bucket = getSupabaseServerClient().storage.from("sketch-media");
  const { error } = await bucket.upload(storagePath, image.buffer, {
    contentType: image.mime,
    upsert: false,
  });
  if (error && !/already exists|duplicate/i.test(error.message)) {
    return apiError(request, { code: "UPSTREAM_FAILED", message: "upload_failed", status: 503 });
  }

  const submission = await prisma.clientPlanSubmission.create({
    data: {
      inspectionId: inspection.id,
      portalAccountId: account.id,
      storagePath,
      contentSha256,
      mimeType: image.mime,
      sizeBytes: image.buffer.length,
      consentVersion: CLIENT_PLAN_CONSENT_VERSION,
      consentStatement: CLIENT_PLAN_CONSENT_STATEMENT,
      consentGivenByName: consent.name,
      consentGivenAt: new Date(),
    },
    select: { id: true },
  });

  return NextResponse.json(
    { data: { id: submission.id, status: "submitted_for_review" } },
    { status: 201 },
  );
}
