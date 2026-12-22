/**
 * API Route: /api/elevenlabs/voice
 *
 * Text-to-speech on the calling workspace's OWN ElevenLabs account (Voice add-on).
 * It used to proxy through Synthex on the platform's ElevenLabs credit; owner
 * decision 17/12/2026: "Move to clients own key". Nothing here spends platform
 * money, and there is no fallback to a platform key.
 *
 * POST body: { text: string, voice_id?: string, stream?: boolean } → audio/mpeg
 *   With stream=true, forward the audio as it arrives.
 * GET  ?type=all                                  → the workspace's voices
 *
 * Gates, in order: signed in → Voice add-on (402) → rate limit → active
 * subscription → the add-on workspace's own ElevenLabs key (402 if none).
 */

import { NextRequest, NextResponse } from "next/server";
import { getServerSession } from "next-auth";
import { authOptions } from "@/lib/auth";
import { parseVoiceId } from "@/lib/sms/twilio-credentials";
import { fromException } from "@/lib/api-errors";
import { applyRateLimit } from "@/lib/rate-limiter";
import { requireActiveSubscription } from "@/lib/billing/subscription-gate";
import { requireAddon } from "@/lib/entitlements";
import { VOICE_SKU } from "@/lib/billing/voice-addon";
import {
  NoWorkspaceKeyError,
  resolveWorkspaceElevenLabsKey,
} from "@/lib/ai/resolve-workspace-ai-key";
import { listVoices, streamVoice, textToSpeech, withBrandVoice } from "@/lib/elevenlabs/client";

const NO_KEY_MESSAGE =
  "Voice needs your own ElevenLabs API key — add one in Workspace Settings -> AI Providers.";

/** Shared gates. Returns the workspace's own key, or the refusal to send. */
async function gate(
  request: NextRequest,
  checkLimit: (userId: string) => Promise<NextResponse | null>,
): Promise<{ ok: true; apiKey: string; voiceId?: string | null } | { ok: false; response: NextResponse }> {
  const session = await getServerSession(authOptions);
  if (!session?.user?.id) {
    return { ok: false, response: NextResponse.json({ error: "Unauthorized" }, { status: 401 }) };
  }
  const addonGate = await requireAddon(session.user.id, VOICE_SKU);
  if (!addonGate.allowed) return { ok: false, response: addonGate.response };

  const rateLimited = await checkLimit(session.user.id);
  if (rateLimited) return { ok: false, response: rateLimited };

  const subscriptionGate = await requireActiveSubscription(session.user.id);
  if (subscriptionGate) return { ok: false, response: subscriptionGate };

  try {
    // The key of the workspace whose add-on admitted the call, never another.
    const key = await resolveWorkspaceElevenLabsKey(session.user.id, addonGate.workspaceId);
    return { ok: true, apiKey: key.apiKey, voiceId: key.voiceId };
  } catch (err) {
    if (err instanceof NoWorkspaceKeyError) {
      return {
        ok: false,
        response: NextResponse.json({ error: NO_KEY_MESSAGE, upgradeRequired: true }, { status: 402 }),
      };
    }
    throw err;
  }
}

export async function POST(request: NextRequest) {
  try {
    const g = await gate(request, (userId) =>
      applyRateLimit(request, {
        windowMs: 60 * 1000,
        maxRequests: 10,
        prefix: "elevenlabs-voice",
        key: userId,
        failClosedOnUpstashError: true, // RA-6940 — fail closed on limiter-store outage
      }),
    );
    if (!g.ok) return g.response;

    const body = (await request.json().catch(() => null)) as { text?: unknown; voice_id?: unknown; stream?: unknown } | null;
    const text = body?.text;
    if (!text || typeof text !== "string") {
      return NextResponse.json({ error: "text is required" }, { status: 400 });
    }
    if (text.length > 5000) {
      return NextResponse.json({ error: "Text exceeds 5000 character limit" }, { status: 400 });
    }
    const parsed = parseVoiceId(body?.voice_id);
    if (!parsed.ok) {
      return NextResponse.json({ error: "That voice ID isn't valid." }, { status: 400 });
    }
    const voiceId = parsed.value ?? g.voiceId ?? undefined;

    // Brand cadence settings; the voice is the request's, else the workspace's
    // default, else the brand default.
    const req = withBrandVoice({ text, ...(voiceId ? { voice_id: voiceId } : {}) });
    const credentials = { apiKey: g.apiKey, voiceId: g.voiceId ?? undefined };
    if (body?.stream === true) {
      const readable = await streamVoice(req, credentials);
      return new NextResponse(readable, {
        status: 200,
        headers: {
          "Content-Type": "audio/mpeg",
          "Transfer-Encoding": "chunked",
          "X-Voice-Id": req.voice_id ?? "default",
        },
      });
    }

    const audio = await textToSpeech(req, credentials);

    return new NextResponse(new Uint8Array(audio), {
      status: 200,
      headers: {
        "Content-Type": "audio/mpeg",
        "Cache-Control": "private, no-store",
        "X-Voice-Id": req.voice_id ?? "default",
        "X-Character-Count": String(text.length),
      },
    });
  } catch (error) {
    return fromException(request, error, { stage: "elevenlabs/voice" });
  }
}

export async function GET(request: NextRequest) {
  try {
    const g = await gate(request, (userId) =>
      applyRateLimit(request, {
        windowMs: 60 * 1000,
        maxRequests: 20,
        prefix: "elevenlabs-voices-list",
        key: userId,
        failClosedOnUpstashError: true, // RA-6940 — fail closed on limiter-store outage
      }),
    );
    if (!g.ok) return g.response;

    const type = new URL(request.url).searchParams.get("type") ?? "all";
    if (type !== "all") {
      return NextResponse.json({ error: "Unsupported type. Use ?type=all" }, { status: 400 });
    }
    const result = await listVoices(g.apiKey);
    // The same shape as before the move off Synthex (camelCase, defaultVoices
    // an object), so existing callers keep working. defaultVoices is empty:
    // there are no platform voices any more.
    // The voice a POST without a voice_id uses: the workspace's own, else the brand's.
    const brand = withBrandVoice(g.voiceId ? { voice_id: g.voiceId } : {});
    return NextResponse.json({
      voices: result.voices.map((v) => ({ voiceId: v.voice_id, name: v.name, category: v.category })),
      defaultVoices: {},
      brandVoice: {
        text: brand.text,
        voiceId: brand.voice_id,
        modelId: brand.model_id,
        stability: brand.stability,
        similarityBoost: brand.similarity_boost,
        style: brand.style,
      },
      defaultVoiceId: g.voiceId ?? null,
    });
  } catch (error) {
    return fromException(request, error, { stage: "elevenlabs/voice" });
  }
}
