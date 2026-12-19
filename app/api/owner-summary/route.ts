/**
 * GET /api/owner-summary — the owner's evening summary of open jobs
 * (founder, 17/12/2026).
 *
 *   GET                  → 200 { data: { script, openJobs, movedToday, stuck, withGaps, jobs } }
 *   GET ?format=audio    → 200 audio/mpeg spoken on the workspace's OWN ElevenLabs
 *                          key and Voice ID (BYOK). Never a platform key.
 *                          402 { voiceUnavailable } with no key; 422 with no Voice ID.
 *
 * Owner only: the DB-validated ADMIN who owns their own organisation (verifyTenantAdmin, RA-7647).
 * The text summary is built from records with no AI call. Audio is a paid voice
 * call, so it sits behind the subscription gate (rule 8) and the VOICE add-on,
 * in that order, before the key is resolved.
 */

import type { NextRequest } from "next/server";
import { NextResponse } from "next/server";
import { getServerSession } from "next-auth";
import { authOptions } from "@/lib/auth";
import { verifyTenantAdmin } from "@/lib/admin-auth";
import { apiError, fromException } from "@/lib/api-errors";
import { applyRateLimit } from "@/lib/rate-limiter";
import { requireActiveSubscription } from "@/lib/billing/subscription-gate";
import { requireAddon } from "@/lib/entitlements";
import { VOICE_SKU } from "@/lib/billing/voice-addon";
import { textToSpeech } from "@/lib/elevenlabs/client";
import {
  resolveWorkspaceElevenLabsKey,
  NoWorkspaceKeyError,
} from "@/lib/ai/resolve-workspace-ai-key";
import { buildOwnerSummary } from "@/lib/owner-summary/build";
import { loadOwnerSummaryJobs } from "@/lib/owner-summary/load";

export const runtime = "nodejs";
export const maxDuration = 60;
export const dynamic = "force-dynamic";

export async function GET(request: NextRequest) {
  try {
    const session = await getServerSession(authOptions);
    const auth = await verifyTenantAdmin(session);
    if (auth.response) return auth.response;
    const userId = auth.user!.id;

    const rateLimited = await applyRateLimit(request, {
      windowMs: 60_000,
      maxRequests: 10,
      prefix: "owner-summary",
      key: userId,
      failClosedOnUpstashError: true,
    });
    if (rateLimited) return rateLimited;

    const wantsAudio = new URL(request.url).searchParams.get("format") === "audio";

    if (wantsAudio) {
      const subscriptionGate = await requireActiveSubscription(userId);
      if (subscriptionGate) return subscriptionGate;
      const addonGate = await requireAddon(userId, VOICE_SKU);
      if (!addonGate.allowed) return addonGate.response;
    }

    const jobs = await loadOwnerSummaryJobs({ user: { id: userId, role: "ADMIN" } });
    if (!jobs) {
      return apiError(request, { code: "FORBIDDEN", message: "No job access", status: 403 });
    }
    const summary = buildOwnerSummary(jobs, new Date());

    if (!wantsAudio) return NextResponse.json({ data: summary });

    let voice: { apiKey: string; voiceId?: string };
    try {
      voice = await resolveWorkspaceElevenLabsKey(userId);
    } catch (err) {
      if (err instanceof NoWorkspaceKeyError) {
        return NextResponse.json(
          {
            error:
              "Spoken summaries use your own ElevenLabs key. Add one in Workspace Settings -> AI Providers.",
            voiceUnavailable: true,
          },
          { status: 402 },
        );
      }
      throw err;
    }
    if (!voice.voiceId) {
      return NextResponse.json(
        {
          error: "No ElevenLabs Voice ID set. Choose one in Workspace Settings -> AI Providers.",
          voiceUnavailable: true,
        },
        { status: 422 },
      );
    }

    const buf = await textToSpeech(
      { text: summary.script },
      { apiKey: voice.apiKey, voiceId: voice.voiceId },
    );
    return new NextResponse(Uint8Array.from(buf), {
      status: 200,
      headers: { "Content-Type": "audio/mpeg", "Cache-Control": "no-store" },
    });
  } catch (error) {
    return fromException(request, error, { stage: "owner-summary" });
  }
}
