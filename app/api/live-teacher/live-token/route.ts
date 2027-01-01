import { NextRequest, NextResponse } from "next/server";
import { getServerSession } from "next-auth";
import { authOptions } from "@/lib/auth";
import { applyRateLimit } from "@/lib/rate-limiter";
import { apiError, fromException } from "@/lib/api-errors";
import {
  resolveWorkspaceAiKey,
  NoWorkspaceKeyError,
} from "@/lib/ai/resolve-workspace-ai-key";
import { getProviderCredentials } from "@/lib/workspace/provider-connections";
import { requireAddon } from "@/lib/entitlements";
import { AI_COPILOT_SKU } from "@/lib/billing/ai-copilot-addon";
import { hasActiveSubscription } from "@/lib/billing/subscription-gate";
import { reportError } from "@/lib/observability";

/**
 * POST /api/live-teacher/live-token
 *
 * Margot live voice (founder ruling 17/12/2026): the technician's phone talks
 * straight to Google's Live Interactions API over WebRTC on the workspace's
 * OWN Gemini key, so every cent of voice is billed to the client and no relay
 * server is needed.
 *
 * Google's documented browser pattern (Live Interactions, v1beta): the backend
 * creates a live interaction with the API key (system instruction, tools,
 * store: false), then mints an interaction-scoped auth token. The phone uses
 * only that token for the WebRTC SDP exchange. The key never leaves the
 * server; the response carries the interaction id and the token only.
 *
 * Body (optional): { interactionId } to mint a fresh token for an existing
 * interaction before the old one expires (reconnection). Same gates as /turn,
 * in the same order: session -> subscription -> Margot add-on -> key.
 */

const LIVE_BASE = "https://generativelanguage.googleapis.com/v1beta";

/**
 * Margot's spoken instruction for the live session. Short on purpose: voice
 * turns, one room at a time, the room walk comes from the read-only
 * check_room_gaps tool the phone forwards to /api/live-teacher/live-tool.
 */
export const LIVE_SYSTEM_INSTRUCTION = [
  "You are Margot, a restoration coach speaking to an Australian or New Zealand technician on site through an earpiece.",
  "Use Australian English. Keep every reply under two short sentences.",
  "When the technician asks to walk the rooms, which room is next, or what a room still needs, call check_room_gaps and say its nextPrompt plainly, one room at a time, then wait for them to capture it.",
  "If nextPrompt is null, tell them every room on the plan is complete.",
  "Never invent a standard clause. Never say something is recorded unless a tool said so.",
].join(" ");

export const LIVE_TOOLS = [
  {
    type: "function",
    name: "check_room_gaps",
    description:
      "Walk the inspection's floor plan room by room and return what each room still needs, plus nextPrompt: the one question to ask next. Read-only.",
    parameters: { type: "object", properties: {} },
  },
];

/** Google's GA live voice model (Gemini Live 1, released December 2026). */
export const LIVE_VOICE_DEFAULT_MODEL = "gemini-live-1";

/** The token stops working after this; the client asks for a fresh one. */
const TOKEN_LIFETIME_MS = 30 * 60_000;
const UPSTREAM_TIMEOUT_MS = 10_000;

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
    maxRequests: 20,
    windowMs: 60_000,
    key: session.user.id,
    prefix: "live-teacher-live-token",
    failClosedOnUpstashError: true,
  });
  if (rateLimited) return rateLimited;

  if (!(await hasActiveSubscription(session.user.id))) {
    return NextResponse.json(
      { error: "Active subscription required for Live Teacher", upgradeRequired: true },
      { status: 402 },
    );
  }

  const addonGate = await requireAddon(session.user.id, AI_COPILOT_SKU);
  if (!addonGate.allowed) return addonGate.response;

  let apiKey: string;
  let model = LIVE_VOICE_DEFAULT_MODEL;
  try {
    const resolved = await resolveWorkspaceAiKey(session.user.id, "GOOGLE");
    apiKey = resolved.apiKey;
    const credentials = await getProviderCredentials(resolved.workspaceId, "GOOGLE");
    // Only a live-capable model can be locked into a Live API token; any other
    // saved Gemini model (e.g. a text model) falls back to the live default.
    if (credentials?.model && /live/i.test(credentials.model)) {
      model = credentials.model.replace(/^models\//, "");
    }
  } catch (err) {
    if (err instanceof NoWorkspaceKeyError) {
      return apiError(request, {
        code: "PAYMENT_REQUIRED",
        message:
          "Live voice runs on your workspace's own Gemini API key. Add one in Workspace Settings -> AI Providers.",
        status: 402,
      });
    }
    return fromException(request, err, { stage: "live-token-key" });
  }

  let refreshFor: string | null = null;
  try {
    const raw = await request.text();
    if (raw) {
      const body = JSON.parse(raw) as { interactionId?: unknown };
      if (typeof body.interactionId === "string") {
        if (!/^[A-Za-z0-9_-]{1,200}$/.test(body.interactionId)) {
          return apiError(request, {
            code: "VALIDATION",
            message: "interactionId is not valid",
            status: 400,
          });
        }
        refreshFor = body.interactionId;
      }
    }
  } catch {
    return apiError(request, {
      code: "VALIDATION",
      message: "Body must be JSON",
      status: 400,
    });
  }

  const now = Date.now();
  const expireTime = new Date(now + TOKEN_LIFETIME_MS).toISOString();
  const headers = { "x-goog-api-key": apiKey, "Content-Type": "application/json" };
  const upstreamFailed = (stage: string, status: number) => {
    // Rule 7: log the upstream status, never the key or the upstream body.
    reportError(new Error(`Google ${stage} failed`), {
      route: "/api/live-teacher/live-token",
      stage,
      status,
    });
    return apiError(request, {
      code: "UPSTREAM_FAILED",
      message:
        "Google did not issue a live voice pass. Check the Gemini key in Workspace Settings -> AI Providers.",
      status: 502,
    });
  };

  try {
    let interactionId = refreshFor;
    if (!interactionId) {
      const created = await fetch(`${LIVE_BASE}/interactions`, {
        method: "POST",
        headers,
        body: JSON.stringify({
          model,
          store: false,
          system_instruction: LIVE_SYSTEM_INSTRUCTION,
          tools: LIVE_TOOLS,
          // speech_config omitted: Google's default voice (Fola). Language
          // codes accepted for speech_config are not confirmed for en-AU.
        }),
        signal: AbortSignal.timeout(UPSTREAM_TIMEOUT_MS),
      });
      if (!created.ok) return upstreamFailed("interaction create", created.status);
      const createdJson = (await created.json()) as { id?: string };
      if (!createdJson.id) return upstreamFailed("interaction create (no id)", 200);
      interactionId = createdJson.id;
    }

    const res = await fetch(
      `${LIVE_BASE}/interactions/${encodeURIComponent(interactionId)}/auth_tokens`,
      {
        method: "POST",
        headers,
        body: JSON.stringify({ expire_time: expireTime }),
        signal: AbortSignal.timeout(UPSTREAM_TIMEOUT_MS),
      },
    );
    if (!res.ok) return upstreamFailed("token mint", res.status);

    const json = (await res.json()) as { auth_token?: string; expires_at?: string };
    const token = json.auth_token;
    if (!token) return upstreamFailed("token mint (no auth_token)", 200);

    return NextResponse.json({
      data: {
        interactionId,
        token,
        model,
        expiresAt: json.expires_at ?? expireTime,
      },
    });
  } catch (err) {
    return fromException(request, err, { stage: "live-token-mint" });
  }
}
