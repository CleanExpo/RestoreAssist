import { NextRequest, NextResponse } from "next/server";
import { getServerSession } from "next-auth";
import { authOptions } from "@/lib/auth";
import { applyRateLimit } from "@/lib/rate-limiter";
import { apiError, fromException } from "@/lib/api-errors";
import { dispatchTool } from "@/lib/live-teacher/tools";
import { requireAddon } from "@/lib/entitlements";
import { AI_COPILOT_SKU } from "@/lib/billing/ai-copilot-addon";
import { hasActiveSubscription } from "@/lib/billing/subscription-gate";

/**
 * POST /api/live-teacher/live-tool
 *
 * The phone side of Margot's live voice receives a function_call from Google
 * over WebRTC and forwards it here. Tools always run on the server, through
 * dispatchTool, which re-checks that the inspection belongs to the caller
 * (tenancy) before anything runs. The phone never runs a tool itself.
 *
 * Read-only only: the live session declares a single tool, check_room_gaps,
 * and this route refuses every other name, so a spoken session can never
 * write to a job.
 *
 * Body: { inspectionId: string, name: string }
 * Model-supplied arguments are ignored: the inspection id comes from the
 * technician's open job, never from the model.
 */

export const LIVE_TOOL_ALLOWLIST = ["check_room_gaps"] as const;
type LiveToolName = (typeof LIVE_TOOL_ALLOWLIST)[number];

export async function POST(request: NextRequest) {
  const session = await getServerSession(authOptions);
  if (!session?.user?.id) {
    return apiError(request, {
      code: "UNAUTHORIZED",
      message: "Unauthorized",
      status: 401,
    });
  }

  const rateLimited = await applyRateLimit(request, {
    maxRequests: 60,
    windowMs: 60_000,
    key: session.user.id,
    prefix: "live-teacher-live-tool",
    failClosedOnUpstashError: true,
  });
  if (rateLimited) return rateLimited;

  // Same entitlement gates as the session that issued the live pass.
  if (!(await hasActiveSubscription(session.user.id))) {
    return NextResponse.json(
      { error: "Active subscription required for Live Teacher", upgradeRequired: true },
      { status: 402 },
    );
  }
  const addonGate = await requireAddon(session.user.id, AI_COPILOT_SKU, { access: "new_work" });
  if (!addonGate.allowed) return addonGate.response;

  let body: { inspectionId?: unknown; name?: unknown };
  try {
    body = (await request.json()) as typeof body;
  } catch {
    return apiError(request, { code: "VALIDATION", message: "Body must be JSON", status: 400 });
  }

  const inspectionId = typeof body.inspectionId === "string" ? body.inspectionId : "";
  const name = typeof body.name === "string" ? body.name : "";
  if (!inspectionId || inspectionId.length > 100) {
    return apiError(request, { code: "VALIDATION", message: "inspectionId is required", status: 400 });
  }
  if (!(LIVE_TOOL_ALLOWLIST as readonly string[]).includes(name)) {
    return apiError(request, {
      code: "VALIDATION",
      message: "That tool is not available in a live voice session",
      status: 400,
    });
  }

  try {
    const result = await dispatchTool(name as LiveToolName, { inspectionId }, {
      userId: session.user.id,
      role: (session.user as { role?: string }).role,
    });
    return NextResponse.json({ data: result });
  } catch (err) {
    const message = err instanceof Error ? err.message : "";
    if (/tenancy check failed \((403|404)\)/.test(message)) {
      return apiError(request, { code: "FORBIDDEN", message: "Not your inspection", status: 403 });
    }
    return fromException(request, err, { stage: "live-tool" });
  }
}
