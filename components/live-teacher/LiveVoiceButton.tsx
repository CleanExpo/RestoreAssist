"use client";

/**
 * "Talk to Margot" — live, hands-free voice for an earpiece (founder ruling
 * 17/12/2026). Runs on the workspace's own Gemini key through Google's Live
 * Interactions API over WebRTC; see lib/live-teacher/live-voice-client.ts.
 *
 * When live voice is not possible (no Gemini key, no add-on, an unsupported
 * browser, or the microphone refused) this shows why and leaves tap-to-talk
 * in the panel untouched. No lucide imports (design-md-lint).
 */

import { useCallback, useEffect, useRef, useState } from "react";
import { Button } from "@/components/ui/button";
import {
  browserLiveVoiceDeps,
  startLiveVoice,
  type LiveFallbackReason,
  type LiveVoiceSession,
  type LiveVoiceStatus,
} from "@/lib/live-teacher/live-voice-client";

const FALLBACK_COPY: Record<LiveFallbackReason, string> = {
  no_gemini_key:
    "Live voice runs on your own Gemini API key. Add one in Settings, AI Providers. Tap-to-talk still works.",
  not_entitled: "Live voice needs an active plan with the Margot add-on.",
  unsupported: "This browser cannot run live voice. Tap-to-talk still works.",
  mic_denied: "Allow the microphone to talk to Margot. Tap-to-talk still works.",
  connect_failed: "Could not connect live voice. Try again, or use tap-to-talk.",
};
const ENDED_COPY = "The live call ended, and Margot is no longer listening. Talk to Margot again, or use tap-to-talk.";

export function LiveVoiceButton({ inspectionId }: { inspectionId: string }) {
  const [status, setStatus] = useState<LiveVoiceStatus | "idle">("idle");
  const [notice, setNotice] = useState<string | null>(null);
  const [muted, setMuted] = useState(false);
  const sessionRef = useRef<LiveVoiceSession | null>(null);
  const controllerRef = useRef<AbortController | null>(null);
  const audioRef = useRef<HTMLAudioElement | null>(null);

  // Stops the microphone whether or not it has finished connecting.
  const end = useCallback(() => {
    const controller = controllerRef.current;
    controllerRef.current = null;
    sessionRef.current = null;
    controller?.abort();
    if (audioRef.current) audioRef.current.srcObject = null;
    setNotice(null);
    setMuted(false);
    setStatus("idle");
  }, []);

  useEffect(() => end, [end, inspectionId]);

  const start = useCallback(async () => {
    const controller = new AbortController();
    const current = () => controllerRef.current === controller;
    controllerRef.current = controller;
    setNotice(null);
    setMuted(false);
    setStatus("connecting");
    const result = await startLiveVoice(
      {
        inspectionId,
        onRemoteStream: (stream) => {
          if (current() && audioRef.current) {
            audioRef.current.srcObject = stream;
            void audioRef.current.play().catch(() => undefined);
          }
        },
        // A call that ends by itself starts afresh next time, and never looks muted.
        onStatus: (next) => {
          if (!current()) return;
          if (next === "ended") {
            // Nobody pressed End, so say the call is over. A voice note may still be recording.
            setNotice(ENDED_COPY);
            setMuted(false);
          }
          setStatus(next === "ended" ? "idle" : next);
        },
        signal: controller.signal,
      },
      browserLiveVoiceDeps(),
    );
    if (!result.ok) {
      // Nothing to explain when the person stopped it themselves.
      if (!current()) return;
      setStatus("idle");
      setNotice(FALLBACK_COPY[result.fallback]);
      return;
    }
    if (current()) sessionRef.current = result.session;
  }, [inspectionId]);

  const live = status === "live";
  return (
    <div className="flex flex-col gap-2">
      <audio ref={audioRef} autoPlay aria-hidden="true" />
      <div className="flex gap-2">
        {live ? (
          <>
            <Button type="button" variant="destructive" onClick={end}>
              End live voice
            </Button>
            <Button
              type="button"
              variant="outline"
              aria-pressed={muted}
              onClick={() => {
                const next = !muted;
                sessionRef.current?.setMuted(next);
                setMuted(next);
              }}
            >
              {muted ? "Unmute" : "Mute"}
            </Button>
          </>
        ) : (
          <Button
            type="button"
            variant="outline"
            onClick={() => (status === "connecting" ? end() : void start())}
          >
            {status === "connecting" ? "Connecting… Stop" : "Talk to Margot"}
          </Button>
        )}
      </div>
      {live && (
        <p role="status" className="text-xs text-neutral-500 dark:text-slate-400">
          {muted
            ? "Live. You are muted, so Margot can't hear you."
            : "Live. Margot is listening through your microphone."}
        </p>
      )}
      {notice && (
        <p role="alert" className="text-xs text-amber-700 dark:text-amber-400">
          {notice}
        </p>
      )}
    </div>
  );
}
