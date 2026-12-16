import { NextRequest, NextResponse } from "next/server";
import { getServerSession } from "next-auth";
import { authOptions } from "@/lib/auth";
import { prisma } from "@/lib/prisma";
import {
  generateContentsManifest,
  estimateManifestCost,
} from "@/lib/ai/contents-manifest";
import type {
  AllowedModel,
  VisionInput,
  VisionMediaType,
} from "@/lib/ai/byok-client";
import {
  resolveWorkspaceRouterConfig,
  workspaceRouteAiRequest,
} from "@/lib/ai/workspace-byok-dispatch";
import { BudgetExceededError } from "@/lib/ai/budget-guard";
import { getWorkspaceForUser } from "@/lib/workspace/provider-connections";
import { BYOK_ALLOWED_MODELS } from "@/lib/ai/byok-client";
import { visionManifestToDraft } from "@/lib/ai/contents-manifest-draft-bridge";
import { apiError, fromException } from "@/lib/api-errors";

const CONTENTS_MANIFEST_FAILURE_ERROR = "Contents manifest generation failed";

function budgetRefusalMessage(err: BudgetExceededError): string {
  if (err.reason === "per_call_cap") {
    return "This photo set is too large for one AI request. Try fewer photos at a time.";
  }
  if (err.remainingUsd <= 0) {
    return "Today's AI budget is used up. It resets at 10 am Brisbane time (11 am in Sydney and Melbourne during daylight saving), or you can raise the budget in Workspace Settings \u2192 AI Providers.";
  }

  const cost = err.estimatedCostUsd;
  const remaining = err.remainingUsd;
  // Keep sub-cent differences visible for small requests.
  const digits = remaining < 0.01 || cost?.toFixed(2) === remaining.toFixed(2) ? 6 : 2;
  const estimate = cost == null ? "" : ` (estimated $${cost.toFixed(digits)})`;
  return `This request${estimate} is more than the $${remaining.toFixed(digits)} left today. Try fewer photos.`;
}

/**
 * [RA-405] Contents Manifest API
 * POST — Generate AI contents manifest from inspection photos
 * GET  — Retrieve existing manifest for an inspection
 */

// ━━━ POST: Generate contents manifest ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━

export async function POST(request: NextRequest) {
  const session = await getServerSession(authOptions);
  if (!session?.user?.id) {
    return apiError(request, {
      code: "UNAUTHORIZED",
      message: "Unauthorized",
      status: 401,
    });
  }

  let body: {
    inspectionId: string;
    photos: Array<{ data: string; mediaType: string; label?: string }>;
    model: string;
    context?: {
      jobType?: string;
      rooms?: string[];
      knownDamageType?: string;
    };
  };

  try {
    body = await request.json();
  } catch {
    return apiError(request, {
      code: "VALIDATION",
      message: "Invalid JSON body",
      status: 400,
    });
  }

  // Validate required fields
  if (!body.inspectionId?.trim()) {
    return apiError(request, {
      code: "VALIDATION",
      message: "inspectionId is required",
      status: 400,
    });
  }

  if (!Array.isArray(body.photos) || body.photos.length === 0) {
    return apiError(request, {
      code: "VALIDATION",
      message: "At least one photo is required",
      status: 400,
    });
  }

  if (body.photos.length > 20) {
    return apiError(request, {
      code: "VALIDATION",
      message: "Maximum 20 photos per manifest",
      status: 400,
    });
  }

  if (!body.model) {
    return apiError(request, {
      code: "VALIDATION",
      message: "model is required",
      status: 400,
    });
  }

  // Validate model against allowlist
  if (!(BYOK_ALLOWED_MODELS as readonly string[]).includes(body.model)) {
    return apiError(request, {
      code: "VALIDATION",
      message: `Model "${body.model}" not in allowlist. Allowed: ${BYOK_ALLOWED_MODELS.join(", ")}`,
      status: 400,
    });
  }

  try {
    // Verify the inspection exists and belongs to user's org
    const inspection = await prisma.inspection.findFirst({
      where: {
        id: body.inspectionId,
        userId: session.user.id,
      },
      select: {
        id: true,
        inspectionNumber: true,
        propertyAddress: true,
        inspectionWorkflow: {
          select: { jobType: true },
        },
      },
    });

    if (!inspection) {
      return apiError(request, {
        code: "NOT_FOUND",
        message: "Inspection not found",
        status: 404,
      });
    }

    // Build vision inputs
    const validMediaTypes = new Set([
      "image/jpeg",
      "image/png",
      "image/webp",
      "image/gif",
    ]);

    const photos: VisionInput[] = body.photos
      .filter((p) => p.data && validMediaTypes.has(p.mediaType))
      .map((p) => ({
        data: p.data,
        mediaType: p.mediaType as VisionMediaType,
        label: p.label,
      }));

    if (photos.length === 0) {
      return apiError(request, {
        code: "VALIDATION",
        message: "No valid photos provided. Supported: JPEG, PNG, WebP, GIF",
        status: 400,
      });
    }

    // BYOK key is resolved SERVER-SIDE from the caller's workspace — never
    // trusted from the request body (which any caller could forge).
    // RA-7585: not from Inspection.workspaceId, which no create path writes,
    // so it is null on every production inspection. Same resolution as
    // report generation (resolveWorkspaceAiKey).
    const workspace = await getWorkspaceForUser(session.user.id);
    if (!workspace) {
      return apiError(request, {
        code: "VALIDATION",
        message:
          "Your account is not linked to a workspace. Configure AI Providers in Workspace Settings to use the contents manifest.",
        status: 422,
      });
    }

    const routerConfig = await resolveWorkspaceRouterConfig(
      workspace.id,
      body.model as AllowedModel,
    );
    if (!routerConfig) {
      return apiError(request, {
        code: "VALIDATION",
        message:
          "No active AI provider configured for this workspace. Add your API key in Workspace Settings → AI Providers.",
        status: 422,
      });
    }

    // Build context — merge request context with inspection data
    const context = {
      jobType:
        body.context?.jobType ??
        inspection.inspectionWorkflow?.jobType ??
        undefined,
      rooms: body.context?.rooms,
      knownDamageType: body.context?.knownDamageType,
    };

    const member = await prisma.workspaceMember.findFirst({
      where: { workspaceId: workspace.id, userId: session.user.id, status: "ACTIVE" },
      select: { id: true },
    });

    const manifest = await generateContentsManifest(
      body.inspectionId,
      photos,
      context,
      // Through the workspace chokepoint: daily budget enforced, usage logged.
      (req) =>
        workspaceRouteAiRequest(workspace.id, req, {
          memberId: member?.id,
          preferredModel: body.model as AllowedModel,
        }),
    );

    // Persist into the durable Contents Manifest draft so /contents and
    // reload don't lose AI-from-photos results (technician SSOT).
    const draft = visionManifestToDraft(manifest);
    await prisma.inspection.update({
      where: { id: inspection.id, userId: session.user.id },
      data: { contentsManifestDraft: JSON.stringify(draft) },
    });

    return NextResponse.json({
      manifest,
      draft,
      persisted: true,
      inspection: {
        id: inspection.id,
        inspectionNumber: inspection.inspectionNumber,
        propertyAddress: inspection.propertyAddress,
      },
    });
  } catch (err) {
    if (err instanceof BudgetExceededError) {
      return err.reason === "check_unavailable"
        ? apiError(request, {
            code: "GOVERNOR_UNAVAILABLE",
            message:
              "The AI budget check is unavailable right now. Try again in a few minutes.",
            status: 503,
            err,
            stage: "budget",
          })
        : apiError(request, {
            code: "RATE_LIMITED",
            message: budgetRefusalMessage(err),
            status: 429,
            err,
            stage: "budget",
          });
    }
    return apiError(request, {
      code: "INTERNAL",
      message: CONTENTS_MANIFEST_FAILURE_ERROR,
      status: 500,
      err,
      stage: "generate",
    });
  }
}

// ━━━ GET: Cost estimate for manifest generation ━━━━━━━━━━━━━━━━━━━━━

export async function GET(request: NextRequest) {
  const session = await getServerSession(authOptions);
  if (!session?.user?.id) {
    return apiError(request, {
      code: "UNAUTHORIZED",
      message: "Unauthorized",
      status: 401,
    });
  }

  const { searchParams } = new URL(request.url);
  const photoCount = parseInt(searchParams.get("photoCount") ?? "1", 10);
  const model = searchParams.get("model") ?? "claude-sonnet-4-6";

  if (!(BYOK_ALLOWED_MODELS as readonly string[]).includes(model)) {
    return apiError(request, {
      code: "VALIDATION",
      message: `Model "${model}" not in allowlist`,
      status: 400,
    });
  }

  try {
    const estimate = estimateManifestCost(
      Math.min(Math.max(photoCount, 1), 20),
      model as AllowedModel,
    );

    return NextResponse.json({
      estimate,
      model,
      photoCount: Math.min(Math.max(photoCount, 1), 20),
      maxPhotos: 20,
    });
  } catch (err) {
    return fromException(request, err, { stage: "estimate" });
  }
}
