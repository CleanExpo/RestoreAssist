/**
 * POST /api/progress/[reportId]/pre-attest — RA-1708 / P0-4.
 *
 * Issues a short-lived consent token after the client has shown the user
 * a content summary AND the user has explicitly clicked "I have read and
 * agree to sign". The attest route then requires this token, validates
 * it (not expired, not consumed, matches user/report/type/contentHash),
 * marks it consumed, and binds IP + user-agent into the integrity hash.
 *
 * Together with the signature, this gives ETA 1999 (AU) §10 and ETA
 * 2002 (NZ) §4 sufficiency: identification (token + IP + UA + auth
 * session), consent (explicit click + bound contentHash), reliability
 * (sha256 chain).
 *
 * Body:
 *   {
 *     attestationType: AttestationType,
 *     contentSummary: string,        // exact prose the user read on screen
 *     consentAcknowledged: true,      // must be literally true
 *     transitionId?: string           // RA-8805: the claim step being signed
 *   }
 *
 * Response: { consentToken: string, expiresAt: string, contentHash: string }
 */

import { NextRequest, NextResponse } from "next/server";
import { getServerSession } from "next-auth";
import { authOptions } from "@/lib/auth";
import { applyRateLimit, getClientIp } from "@/lib/rate-limiter";
import { validateCsrf } from "@/lib/csrf";
import { prisma } from "@/lib/prisma";
import { authoriseAttestation } from "@/lib/progress/attest-authority";
import { computeContentHash } from "@/lib/progress/signature";
import { apiError, fromException } from "@/lib/api-errors";
import { resolveProgressAuthority } from "../_authority";

const ALLOWED_TYPES = new Set([
  "TECHNICIAN_SIGN_OFF",
  "MANAGER_COUNTERSIGN",
  "CARRIER_ACCEPT",
  "LEGAL_CLEAR",
  "CUSTOMER_SIGN_OFF",
  "LABOUR_HIRE_SELF",
]);

const TOKEN_TTL_MS = 15 * 60 * 1000; // 15 minutes
const MIN_CONTENT_LENGTH = 8;
const MAX_CONTENT_LENGTH = 8192;

export async function POST(
  request: NextRequest,
  { params }: { params: Promise<{ reportId: string }> },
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

  const rateLimited = await applyRateLimit(request, {
    maxRequests: 30,
    windowMs: 60 * 1000,
    prefix: "progress:pre-attest",
    key: userId,
  });
  if (rateLimited) return rateLimited;

  const { reportId } = await params;

  let body: {
    attestationType?: string;
    contentSummary?: string;
    consentAcknowledged?: unknown;
    transitionId?: string | null;
  };
  try {
    const parsedBody: unknown = await request.json();
    if (
      typeof parsedBody !== "object" ||
      parsedBody === null ||
      Array.isArray(parsedBody)
    ) {
      return apiError(request, {
        code: "VALIDATION",
        message: "JSON body must be an object",
        status: 400,
      });
    }
    body = parsedBody as {
      attestationType?: string;
      contentSummary?: string;
      consentAcknowledged?: unknown;
      transitionId?: string | null;
    };
  } catch {
    return apiError(request, {
      code: "VALIDATION",
      message: "Invalid JSON body",
      status: 400,
    });
  }

  if (!body.attestationType || !ALLOWED_TYPES.has(body.attestationType)) {
    return apiError(request, {
      code: "VALIDATION",
      message: `attestationType must be one of ${[...ALLOWED_TYPES].join(", ")}`,
      status: 400,
    });
  }
  if (body.consentAcknowledged !== true) {
    return apiError(request, {
      code: "VALIDATION",
      message:
        "consentAcknowledged must be literally true — the user must have clicked the consent control",
      status: 400,
    });
  }
  if (
    typeof body.contentSummary !== "string" ||
    body.contentSummary.length < MIN_CONTENT_LENGTH ||
    body.contentSummary.length > MAX_CONTENT_LENGTH
  ) {
    return apiError(request, {
      code: "VALIDATION",
      message: `contentSummary must be a string between ${MIN_CONTENT_LENGTH} and ${MAX_CONTENT_LENGTH} chars`,
      status: 400,
    });
  }
  if (
    body.transitionId !== undefined &&
    body.transitionId !== null &&
    typeof body.transitionId !== "string"
  ) {
    return apiError(request, {
      code: "VALIDATION",
      message: "transitionId must be a string",
      status: 400,
    });
  }

  const authority = await resolveProgressAuthority(session, reportId);
  if (!authority.ok) {
    return apiError(request, {
      code: authority.status === 401 ? "UNAUTHORIZED" : "NOT_FOUND",
      message: authority.reason,
      status: authority.status,
    });
  }

  // Confirm a ClaimProgress exists for this report and the user has
  // attestation rights for the current state. This blocks pre-issuing
  // tokens against reports the user can't actually sign on.
  const cp = await prisma.claimProgress.findUnique({
    where: { reportId },
    select: { id: true, currentState: true },
  });
  if (!cp) {
    return apiError(request, {
      code: "NOT_FOUND",
      message: "ClaimProgress not found",
      status: 404,
    });
  }
  // RA-8805: the same owner the attest route calls. The pad sends the id of
  // the step being signed, so the check is made against that step and not
  // against the stage the claim has already moved to.
  let allowed;
  try {
    allowed = await authoriseAttestation(prisma, {
      role: authority.role,
      claimProgressId: cp.id,
      currentState: cp.currentState,
      transitionId: body.transitionId,
    });
  } catch (err) {
    return fromException(request, err, { stage: "pre-attest-authority" });
  }
  if (!allowed.ok) {
    return apiError(request, {
      code: allowed.status === 403 ? "FORBIDDEN" : "VALIDATION",
      message: allowed.message,
      status: allowed.status,
    });
  }

  const contentHash = computeContentHash(body.contentSummary);
  const ip = getClientIp(request) ?? null;
  const userAgent = request.headers.get("user-agent") ?? null;
  const expiresAt = new Date(Date.now() + TOKEN_TTL_MS);

  try {
    const token = await prisma.attestationConsentToken.create({
      data: {
        userId,
        reportId,
        attestationType: body.attestationType,
        contentHash,
        ip,
        userAgent,
        expiresAt,
      },
      select: { id: true, expiresAt: true },
    });

    return NextResponse.json({
      consentToken: token.id,
      expiresAt: token.expiresAt.toISOString(),
      contentHash,
    });
  } catch (err) {
    return fromException(request, err, { stage: "pre-attest" });
  }
}
