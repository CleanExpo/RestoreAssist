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

/**
 * POST /api/live-teacher/live-token
 *
 * Margot live voice (founder ruling 17/12/2026): the technician's phone talks
 * straight to Google's Live API on the workspace's OWN Gemini key, so every
 * cent of voice is billed to the client and no relay server is needed.
 *
 * The key never leaves the server. This route uses it to mint a single-use,
 * short-lived Live API token locked to one model, and returns only that token.
 * Same gates as /turn, in the same order: session -> subscription -> Margot
 * add-on -> key.
 */

const AUTH_TOKENS_URL =
  "https://generativelanguage.googleapis.com/v1beta/auth_tokens";

/** Google's GA live voice model (Gemini Live 1, released December 2026). */
export const LIVE_VOICE_DEFAULT_MODEL = "gemini-live-1";

/** A session must start within this window. */
const NEW_SESSION_WINDOW_MS = 60_000;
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

  const now = Date.now();
  const expireTime = new Date(now + TOKEN_LIFETIME_MS).toISOString();
  const newSessionExpireTime = new Date(now + NEW_SESSION_WINDOW_MS).toISOString();

  try {
    const res = await fetch(AUTH_TOKENS_URL, {
      method: "POST",
      headers: {
        "x-goog-api-key": apiKey,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        uses: 1,
        expireTime,
        newSessionExpireTime,
        liveConnectConstraints: {
          model: `models/${model}`,
          config: { responseModalities: ["AUDIO"], sessionResumption: {} },
        },
      }),
      signal: AbortSignal.timeout(UPSTREAM_TIMEOUT_MS),
    });

    if (!res.ok) {
      // Rule 7: log the upstream status, never the key or the upstream body.
      console.error("[live-teacher/live-token] Google token mint failed", {
        status: res.status,
      });
      return apiError(request, {
        code: "UPSTREAM_FAILED",
        message:
          "Google did not issue a live voice pass. Check the Gemini key in Workspace Settings -> AI Providers.",
        status: 502,
      });
    }

    const json = (await res.json()) as { name?: string; token?: { name?: string } };
    const token = json.token?.name ?? json.name;
    if (!token) {
      console.error("[live-teacher/live-token] Google response had no token name");
      return apiError(request, {
        code: "UPSTREAM_FAILED",
        message: "Google did not issue a live voice pass.",
        status: 502,
      });
    }

    return NextResponse.json({
      data: { token, model, expiresAt: expireTime, startBy: newSessionExpireTime },
    });
  } catch (err) {
    return fromException(request, err, { stage: "live-token-mint" });
  }
}
