"use client";

/**
 * RA-396: Voice Copilot session UI — /dashboard/inspections/[id]/voice
 *
 * Uses Web Speech API (browser STT) for Phase 2 demo.
 * Phase 3 will replace with WhisperKit/Moonshine via Capacitor native plugin.
 */

import { useState, useEffect, useRef, useCallback, use } from "react";
import { useRouter } from "next/navigation";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { Card } from "@/components/ui/card";
import { ScrollArea } from "@/components/ui/scroll-area";
import {
  Mic,
  MicOff,
  ArrowLeft,
  CheckCircle2,
  AlertCircle,
  Circle,
  Volume2,
} from "lucide-react";
import type {
  VoiceSession,
  VoiceObservation,
  S500CompletionItem,
  VoiceCopilotMode,
} from "@/lib/voice/types";
import { cn } from "@/lib/utils";
import type { FireWalkthroughResponse } from "@/lib/voice/fire-smoke/schema";
import { FireWalkthrough } from "./_fire/FireWalkthrough";
import { getFireWalkthrough } from "./_fire/fire-client";
import { apiErrorMessage } from "@/lib/api-error-message";
import {
  beginCapture,
  CaptureAccountChangedError,
  sendAs,
  type CaptureOwner,
} from "@/lib/offline/account-boundary";
import {
  FINISHED_JOB_KEPT_ON_SCREEN,
  isFinishedJobRefusal,
} from "@/lib/inspections/finished-job";

/** Words that were spoken but are not on the job (RA-7968). */
interface UnsentWords {
  /** Reused on every retry in one session, so a note cannot be saved twice. */
  key: string;
  sessionId: string;
  transcript: string;
  reason: string;
  /** Who spoke them; Retry never sends them as anyone else. */
  capturedBy: CaptureOwner;
}

const WORDS_NOT_SAVED =
  "That was not saved. Your words are still on the screen. Tap Retry.";

interface PageProps {
  params: Promise<{ id: string }>;
}

/**
 * Fire and smoke claims get the guided make-safe walkthrough; every other
 * job keeps the water-damage copilot below. A failed applicability read is
 * shown as an error, never treated as "not a fire job".
 */
export default function VoiceSessionPage({ params }: PageProps) {
  const { id: inspectionId } = use(params);
  const [fire, setFire] = useState<FireWalkthroughResponse | null>(null);
  const [checked, setChecked] = useState<"loading" | "ready" | "failed">("loading");

  const check = useCallback(async () => {
    setChecked("loading");
    const result = await getFireWalkthrough(inspectionId);
    if (!result.ok) {
      setChecked("failed");
      return;
    }
    setFire(result.data);
    setChecked("ready");
  }, [inspectionId]);

  useEffect(() => {
    void check();
  }, [check]);

  if (checked === "loading") {
    return <div className="flex h-screen items-center justify-center bg-brand-cloud dark:bg-brand-canvas text-sm text-brand-slate dark:text-white/60">Loading</div>;
  }
  if (checked === "failed") {
    return (
      <div role="alert" className="flex h-screen flex-col items-center justify-center gap-3 bg-brand-cloud dark:bg-brand-canvas px-6 text-center text-sm text-brand-navy dark:text-white/80">
        <p>Could not load this job's voice checklist. Check your signal and try again.</p>
        <Button onClick={() => void check()} className="min-h-12 bg-brand-navy text-white">Try again</Button>
      </div>
    );
  }
  if (fire?.applicable) return <FireWalkthrough inspectionId={inspectionId} initial={fire} />;
  return <WaterVoiceSession inspectionId={inspectionId} />;
}

function WaterVoiceSession({ inspectionId }: { inspectionId: string }) {
  const router = useRouter();

  const [mode, setMode] = useState<VoiceCopilotMode>("assisted");
  const [session, setSession] = useState<VoiceSession | null>(null);
  const [_greeting, setGreeting] = useState<string>("");
  const [pendingItems, setPendingItems] = useState<S500CompletionItem[]>([]);
  const [observations, setObservations] = useState<VoiceObservation[]>([]);
  const [unsent, setUnsent] = useState<UnsentWords[]>([]);
  const [isListening, setIsListening] = useState(false);
  const [currentTranscript, setCurrentTranscript] = useState("");
  const [copilotSpeech, setCopilotSpeech] = useState("");
  const [loading, setLoading] = useState(false);
  const [starting, setStarting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  /** The session new words go to; replaced when the server drops an old one. */
  const liveSessionIdRef = useRef<string | null>(null);
  const recognitionRef = useRef<any>(null);
  const scrollRef = useRef<HTMLDivElement>(null);

  // ── Speak text via TTS ──
  const speak = useCallback((text: string) => {
    if ("speechSynthesis" in window) {
      window.speechSynthesis.cancel();
      const utterance = new SpeechSynthesisUtterance(text);
      utterance.rate = 0.95;
      utterance.pitch = 1;
      window.speechSynthesis.speak(utterance);
    }
    setCopilotSpeech(text);
  }, []);

  // ── Start session ──
  const openSession = useCallback(async (send: typeof fetch = fetch) => {
    const res = await send(`/api/inspections/${inspectionId}/voice/session`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ mode }),
    });
    if (!res.ok) throw new Error("Failed to start session");
    const data = await res.json();
    liveSessionIdRef.current = data.session.sessionId;
    setSession(data.session);
    return data;
  }, [inspectionId, mode]);

  const startSession = useCallback(async () => {
    setStarting(true);
    setError(null);
    try {
      const data = await openSession();
      setGreeting(data.greeting);
      setPendingItems(data.pendingItems);
      speak(data.greeting);
    } catch {
      setError("Could not start voice session. Check your connection.");
    } finally {
      setStarting(false);
    }
  }, [openSession, speak]);

  // ── Submit observation ──
  const submitObservation = useCallback(
    async (
      sessionId: string,
      transcript: string,
      capturedBy: CaptureOwner,
      key: string = crypto.randomUUID(),
    ) => {
      setLoading(true);
      let sendTo = sessionId;
      let sendKey = key;
      const keepWords = (reason: string) => {
        setUnsent((prev) => [
          { key: sendKey, sessionId: sendTo, transcript, reason, capturedBy },
          ...prev.filter((words) => words.key !== key),
        ]);
        speak(reason);
      };
      const sendAsSpeaker = sendAs(capturedBy);
      const send = () =>
        sendAsSpeaker(`/api/inspections/${inspectionId}/voice/observation`, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "Idempotency-Key": sendKey,
          },
          body: JSON.stringify({ sessionId: sendTo, transcript }),
        });
      try {
        let res = await send();
        if (res.status === 404) {
          // The server no longer has this voice session (it expires), so no
          // Retry in it could ever work. Nothing was stored. Move the words to
          // the current session, or a new one, once. A new key is needed: the
          // server remembers the 404 against the old one.
          const live = liveSessionIdRef.current;
          sendTo =
            live && live !== sessionId
              ? live
              : (await openSession(sendAsSpeaker)).session.sessionId;
          sendKey = crypto.randomUUID();
          res = await send();
        }
        if (!res.ok) {
          const refusal = await res.json().catch(() => null);
          keepWords(
            isFinishedJobRefusal(res.status, refusal)
              ? (apiErrorMessage(refusal) ?? FINISHED_JOB_KEPT_ON_SCREEN)
              : WORDS_NOT_SAVED,
          );
          return;
        }
        const data = await res.json();

        setUnsent((prev) => prev.filter((words) => words.key !== key));
        setObservations((prev) => [data.observation, ...prev]);
        setPendingItems(data.updatedMissingItems);

        if (data.confirmationPrompt) {
          speak(data.confirmationPrompt);
        }
      } catch (error) {
        keepWords(
          error instanceof CaptureAccountChangedError
            ? error.message
            : WORDS_NOT_SAVED,
        );
      } finally {
        setLoading(false);
      }
    },
    [inspectionId, openSession, speak],
  );

  // ── Web Speech API setup ──
  const startListening = useCallback(() => {
    if (
      !("webkitSpeechRecognition" in window) &&
      !("SpeechRecognition" in window)
    ) {
      setError(
        "Your browser doesn't support voice input. Try Chrome on Android or Safari on iOS.",
      );
      return;
    }

    const w = window as any;
    const SpeechRecognitionAPI =
      w.SpeechRecognition || w.webkitSpeechRecognition;
    const recognition = new SpeechRecognitionAPI();
    recognition.continuous = false;
    recognition.interimResults = true;
    recognition.lang = "en-AU";
    recognition.maxAlternatives = 1;

    const capturedBy = beginCapture();
    recognition.onstart = () => setIsListening(true);
    recognition.onend = () => setIsListening(false);

    recognition.onresult = async (event: any) => {
      const result = event.results[event.results.length - 1];
      const transcript = result[0].transcript;
      setCurrentTranscript(transcript);

      if (result.isFinal && session) {
        setCurrentTranscript("");
        await submitObservation(session.sessionId, transcript, capturedBy);
      }
    };

    recognition.onerror = (event: any) => {
      setIsListening(false);
      if (event.error !== "no-speech") {
        setError(`Mic error: ${apiErrorMessage(event.error)}`);
      }
    };

    recognitionRef.current = recognition;
    recognition.start();
  }, [session, submitObservation]);

  const stopListening = useCallback(() => {
    recognitionRef.current?.stop();
  }, []);

  // Scroll to top of observation feed on new entry
  useEffect(() => {
    scrollRef.current?.scrollTo({ top: 0, behavior: "smooth" });
  }, [observations.length]);

  const criticalMissing = pendingItems.filter((i) => i.priority === 1);

  // ── Render ──
  return (
    <div className="flex flex-col h-screen bg-brand-cloud dark:bg-brand-canvas text-brand-navy dark:text-white">
      {/* Header */}
      <div className="flex items-center gap-3 px-4 py-3 border-b border-brand-mist dark:border-white/10">
        <Button
          variant="ghost"
          size="icon"
          onClick={() => router.push(`/dashboard/inspections/${inspectionId}`)}
          className="text-brand-slate dark:text-white/60 hover:text-brand-navy dark:hover:text-white"
          aria-label="Back to inspection"
        >
          <ArrowLeft className="h-5 w-5" />
        </Button>
        <div className="flex-1">
          <p className="text-sm font-semibold text-brand-navy dark:text-white">Voice Copilot</p>
          <p className="text-xs text-brand-slate dark:text-white/50">AS-IICRC S500:2025</p>
        </div>
        {session && (
          <Badge
            variant="outline"
            className="text-xs border-brand-mist dark:border-white/20 text-brand-slate dark:text-white/60"
          >
            {mode}
          </Badge>
        )}
      </div>

      {!session ? (
        /* ── Pre-session: mode selection ── */
        <div className="flex-1 flex flex-col items-center justify-center gap-6 px-6">
          <div className="text-center">
            <h1 className="text-2xl font-bold text-brand-navy dark:text-white mb-2">
              Voice Copilot
            </h1>
            <p className="text-brand-slate dark:text-white/60 text-sm max-w-xs">
              Captures AS-IICRC S500:2025 evidence hands-free while you work on site.
            </p>
          </div>

          <div className="w-full max-w-xs space-y-3">
            <p className="text-xs text-brand-slate dark:text-white/40 uppercase tracking-wider text-center">
              Mode
            </p>
            {(["guided", "assisted", "dictation"] as VoiceCopilotMode[]).map(
              (m) => (
                <button
                  key={m}
                  onClick={() => setMode(m)}
                  className={cn(
                    "w-full px-4 py-3 rounded-xl border text-sm text-left transition-colors",
                    mode === m
                      ? "border-brand-bronze dark:border-brand-gold bg-brand-bronze/10 dark:bg-brand-gold/10 text-brand-navy dark:text-white"
                      : "border-brand-mist dark:border-white/10 text-brand-slate dark:text-white/60 hover:border-brand-mist dark:hover:border-white/30",
                  )}
                >
                  <span className="font-medium capitalize">{m}</span>
                  <span className="block text-xs mt-0.5 text-brand-slate dark:text-white/40">
                    {m === "guided" &&
                      "Step-by-step instructions — for newer techs"}
                    {m === "assisted" &&
                      "Prompts when needed — for experienced techs"}
                    {m === "dictation" &&
                      "Exceptions only — for senior operators"}
                  </span>
                </button>
              ),
            )}
          </div>

          {error && <p className="text-destructive text-sm text-center">{error}</p>}

          <Button
            onClick={startSession}
            disabled={starting}
            className="w-full max-w-xs bg-brand-navy hover:bg-brand-navy/80 text-white"
          >
            {starting ? "Starting…" : "Start Session"}
          </Button>
        </div>
      ) : (
        /* ── Active session ── */
        <div className="flex-1 flex flex-col overflow-hidden">
          {/* Copilot speech bubble */}
          {copilotSpeech && (
            <div className="dark px-4 py-3 bg-brand-navy/60 border-b border-white/10">
              <div className="flex items-start gap-2">
                <Volume2 className="h-4 w-4 text-brand-gold mt-0.5 shrink-0" />
                <p className="text-sm text-brand-navy dark:text-white/90">{copilotSpeech}</p>
              </div>
            </div>
          )}

          {/* Missing items summary */}
          {criticalMissing.length > 0 && (
            <div className="px-4 py-2 bg-amber-50 dark:bg-amber-900/30 border-b border-amber-500/20">
              <p className="text-xs text-amber-700 dark:text-amber-300">
                {criticalMissing.length} critical item
                {criticalMissing.length !== 1 ? "s" : ""} needed before you
                leave site
              </p>
            </div>
          )}

          {/* Observations feed */}
          <ScrollArea
            className="flex-1 px-4"
            ref={scrollRef as React.RefObject<HTMLDivElement>}
          >
            <div className="py-4 space-y-2">
              {/* Live interim transcript */}
              {currentTranscript && (
                <Card className="p-3 bg-brand-navy/5 dark:bg-white/5 border-brand-mist dark:border-white/10">
                  <p className="text-sm text-brand-slate dark:text-white/40 italic">
                    {currentTranscript}…
                  </p>
                </Card>
              )}

              {unsent.map((words) => (
                <Card
                  key={words.key}
                  role="alert"
                  className="p-3 bg-amber-50 dark:bg-amber-900/30 border-amber-500/40"
                >
                  <p className="text-sm text-brand-navy dark:text-white/90">
                    {words.transcript}
                  </p>
                  <p className="mt-1 text-xs text-amber-700 dark:text-amber-300">
                    {words.reason}
                  </p>
                  <Button
                    variant="outline"
                    onClick={() =>
                      void submitObservation(
                        words.sessionId,
                        words.transcript,
                        words.capturedBy,
                        words.key,
                      )
                    }
                    disabled={loading}
                    className="mt-2 min-h-11"
                  >
                    Retry
                  </Button>
                </Card>
              ))}

              {observations.length === 0 && unsent.length === 0 && !currentTranscript && (
                <div className="text-center py-8 text-brand-slate dark:text-white/30 text-sm">
                  Tap the mic and start talking
                </div>
              )}

              {observations.map((obs) => (
                <Card key={obs.id} className="p-3 bg-brand-navy/5 dark:bg-white/5 border-brand-mist dark:border-white/10">
                  <div className="flex items-start justify-between gap-2">
                    <div className="flex-1 min-w-0">
                      <p className="text-sm text-brand-navy dark:text-white/90 truncate">
                        {obs.rawTranscript}
                      </p>
                      {obs.parsed.value !== undefined &&
                        obs.parsed.value !== null && (
                          <p className="text-xs text-brand-bronze dark:text-brand-gold mt-0.5">
                            {obs.parsed.value}
                            {obs.parsed.unit === "%"
                              ? "%"
                              : ` ${obs.parsed.unit}`}
                            {obs.parsed.room ? ` — ${obs.parsed.room}` : ""}
                            {obs.parsed.material
                              ? ` · ${obs.parsed.material}`
                              : ""}
                          </p>
                        )}
                      {obs.parsed.s500Section && (
                        <p className="text-xs text-brand-slate dark:text-white/30 mt-0.5">
                          AS-IICRC S500:2025 {obs.parsed.s500Section}
                        </p>
                      )}
                    </div>
                    <ConfidenceBadge
                      confidence={obs.confidence}
                      stored={!!obs.storedAt}
                    />
                  </div>
                </Card>
              ))}
            </div>
          </ScrollArea>

          {/* S500 checklist summary */}
          <div className="px-4 py-2 border-t border-brand-mist dark:border-white/10">
            <div className="flex gap-1 flex-wrap">
              {pendingItems.slice(0, 5).map((item) => (
                <div
                  key={item.id}
                  className="flex items-center gap-1 text-xs text-brand-slate dark:text-white/40"
                  title={item.label}
                >
                  {item.complete ? (
                    <CheckCircle2 className="h-3 w-3 text-success" />
                  ) : item.priority === 1 ? (
                    <AlertCircle className="h-3 w-3 text-amber-700 dark:text-amber-400" />
                  ) : (
                    <Circle className="h-3 w-3" />
                  )}
                  <span className="max-w-[80px] truncate">
                    {item.label.split(" ")[0]}
                  </span>
                </div>
              ))}
            </div>
          </div>

          {/* Mic button */}
          <div className="flex justify-center py-6">
            <button
              onPointerDown={startListening}
              onPointerUp={stopListening}
              onPointerLeave={stopListening}
              disabled={loading}
              className={cn(
                "w-20 h-20 rounded-full flex items-center justify-center transition-all",
                isListening
                  ? "bg-red-500 scale-110 shadow-[0_0_30px_rgba(239,68,68,0.5)]"
                  : "bg-brand-navy hover:bg-brand-navy/80",
                loading && "opacity-50",
              )}
              aria-label={
                isListening ? "Recording — release to stop" : "Hold to speak"
              }
            >
              {isListening ? (
                <MicOff className="h-8 w-8 text-brand-navy dark:text-white" />
              ) : (
                <Mic className="h-8 w-8 text-brand-navy dark:text-white" />
              )}
            </button>
          </div>
          <p className="text-center text-xs text-brand-slate dark:text-white/30 pb-4">
            {isListening ? "Listening…" : "Hold to speak"}
          </p>
        </div>
      )}
    </div>
  );
}

function ConfidenceBadge({
  confidence,
  stored,
}: {
  confidence: "high" | "medium" | "low";
  stored: boolean;
}) {
  if (stored) {
    return <CheckCircle2 className="h-4 w-4 text-success shrink-0" />;
  }
  return (
    <span
      className={cn(
        "text-xs px-1.5 py-0.5 rounded shrink-0",
        confidence === "high" && "bg-green-50 dark:bg-green-900/40 text-green-700 dark:text-green-400",
        confidence === "medium" && "bg-amber-50 dark:bg-amber-900/40 text-amber-700 dark:text-amber-400",
        confidence === "low" && "bg-red-50 dark:bg-red-900/40 text-red-700 dark:text-red-400",
      )}
    >
      {confidence}
    </span>
  );
}
