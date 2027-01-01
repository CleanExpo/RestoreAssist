"use client";

/**
 * RA-7031 (RA-1132i) — Live Teacher panel container.
 *
 * Drives the existing backend: POST /api/live-teacher/session to open a session,
 * then POST /api/live-teacher/turn (SSE) per question. Renders the streamed
 * answer with clause citations via TranscriptStream. Text-first; browser Web
 * Speech (mic) + speechSynthesis (TTS) are progressive enhancements that only
 * appear when supported. No lucide imports (design-md-lint bans net-new icons).
 *
 * The /turn route is the real gate, and it now returns THREE distinct 402s, in
 * the order the customer has to resolve them:
 *
 *   { upgradeRequired: true }   inactive subscription      -> subscribe
 *   { code: "ADDON_REQUIRED" }  no AI_COPILOT entitlement  -> enable the add-on
 *   PAYMENT_REQUIRED            no Anthropic or OpenRouter key -> add a key
 *
 * Each maps to its own call-to-action below. They must be discriminated, not
 * fallen through: telling a workspace to add an API key when the real blocker
 * is the add-on sends them to do work that changes nothing.
 */

import { useCallback, useEffect, useRef, useState } from "react";
import { useRouter } from "next/navigation";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { Textarea } from "@/components/ui/textarea";
import { cn } from "@/lib/utils";
import { VoiceNoteButton } from "@/components/voice/voice-note-button";
import { TranscriptStream } from "./TranscriptStream";
import { LiveVoiceButton } from "./LiveVoiceButton";
import {
  isSavedHazard,
  streamTurn,
  summariseHazardProposal,
  type LiveTeacherProposal,
  type LiveTeacherToolCall,
  type TranscriptTurn,
} from "@/lib/live-teacher/turn-stream";
import { apiErrorMessage } from "@/lib/api-error-message";

type Jurisdiction = "AU" | "NZ";
type Gate = "subscription" | "addon" | "byok" | "session";

interface VoiceAssistantProps {
  inspectionId: string;
  jurisdiction?: Jurisdiction;
}

interface MinimalRecognition {
  lang: string;
  interimResults: boolean;
  continuous: boolean;
  onresult:
    | ((e: { results: ArrayLike<ArrayLike<{ transcript: string }>> }) => void)
    | null;
  onend: (() => void) | null;
  onerror: (() => void) | null;
  start: () => void;
  stop: () => void;
}

function getRecognitionCtor(): (new () => MinimalRecognition) | null {
  if (typeof window === "undefined") return null;
  const w = window as unknown as {
    SpeechRecognition?: new () => MinimalRecognition;
    webkitSpeechRecognition?: new () => MinimalRecognition;
  };
  return w.SpeechRecognition ?? w.webkitSpeechRecognition ?? null;
}

// RA-7031 (F10): device-segment pilot telemetry needs the real OS, not a
// hardcoded "web". Derived from the UA so an on-site phone session is
// distinguishable from a desktop one. SSR-safe (no navigator → "web").
function deviceOsFromUserAgent(): "ios" | "android" | "web" {
  if (typeof navigator === "undefined") return "web";
  const ua = navigator.userAgent;
  if (/iPhone|iPad|iPod/i.test(ua)) return "ios";
  if (/Android/i.test(ua)) return "android";
  return "web";
}

export const ROOM_WALK_UTTERANCE =
  "Walk me through the rooms. Which room is next, and what does it still need?";

export function VoiceAssistant({
  inspectionId,
  jurisdiction = "AU",
}: VoiceAssistantProps) {
  const router = useRouter();
  const [turns, setTurns] = useState<TranscriptTurn[]>([]);
  const [input, setInput] = useState("");
  const [busy, setBusy] = useState(false);
  const [gate, setGate] = useState<Gate | null>(null);
  const [error, setError] = useState<string | null>(null);
  // RA-7051: read replies aloud by default — voice-lite push-to-talk pairs a
  // spoken answer with the spoken question so the tech can stay hands-free.
  const [speakReplies, setSpeakReplies] = useState(true);
  const [listening, setListening] = useState(false);
  const [micSupported, setMicSupported] = useState(false);
  // RA-7051: Whisper (via VoiceNoteButton) is the primary mic. It flips to the
  // Web Speech fallback only after the transcribe route answers 402 (the
  // workspace has no OpenAI key).
  const [whisperUnavailable, setWhisperUnavailable] = useState(false);
  const [ttsSupported, setTtsSupported] = useState(false);
  const [proposals, setProposals] = useState<LiveTeacherProposal[]>([]);
  /** Why a hazard was not recorded, by hazard: each card says its own. */
  const [hazardProblems, setHazardProblems] = useState<Record<string, string>>({});
  // Every hazard whose answer is still to come: more than one can be sent at once.
  const [confirming, setConfirming] = useState<ReadonlySet<string>>(new Set());

  const sessionRef = useRef<string | null>(null);
  const idRef = useRef(0);
  const recognitionRef = useRef<MinimalRecognition | null>(null);

  useEffect(() => {
    setMicSupported(getRecognitionCtor() !== null);
    setTtsSupported(
      typeof window !== "undefined" && "speechSynthesis" in window,
    );
  }, []);

  // RA-7051: stop any in-progress TTS when the tech unticks "Read replies
  // aloud" and on unmount — otherwise a spoken answer keeps playing after the
  // panel is closed or the toggle is turned off.
  useEffect(() => {
    const cancel = () => {
      if (typeof window !== "undefined" && "speechSynthesis" in window) {
        window.speechSynthesis.cancel();
      }
    };
    if (!speakReplies) cancel();
    return cancel;
  }, [speakReplies]);

  const nextId = () => `t${(idRef.current += 1)}`;

  const patchTurn = useCallback(
    (id: string, patch: Partial<TranscriptTurn>) => {
      setTurns((prev) =>
        prev.map((t) => (t.id === id ? { ...t, ...patch } : t)),
      );
    },
    [],
  );

  const speak = useCallback(
    (text: string) => {
      if (typeof window === "undefined" || !("speechSynthesis" in window)) return;
      const u = new SpeechSynthesisUtterance(text);
      u.lang = jurisdiction === "NZ" ? "en-NZ" : "en-AU";
      window.speechSynthesis.cancel();
      window.speechSynthesis.speak(u);
    },
    [jurisdiction],
  );

  const ensureSession = useCallback(async (): Promise<string> => {
    if (sessionRef.current) return sessionRef.current;
    const res = await fetch("/api/live-teacher/session", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        inspectionId,
        jurisdiction,
        deviceOs: deviceOsFromUserAgent(),
        hadLidar: false,
      }),
    });
    if (!res.ok) {
      throw new Error(
        res.status === 404
          ? "This inspection could not be found."
          : "Could not start a Live Teacher session.",
      );
    }
    const body = await res.json();
    const sid = body?.data?.sessionId as string | undefined;
    if (!sid) throw new Error("Could not start a Live Teacher session.");
    sessionRef.current = sid;
    return sid;
  }, [inspectionId, jurisdiction]);

  // `override` lets a one-tap action (Walk the rooms) ask a fixed question
  // without the tech typing it. The tech still started it by tapping.
  const send = useCallback(async (override?: string) => {
    const utterance = (override ?? input).trim();
    if (!utterance || busy) return;
    setError(null);
    setGate(null);

    const userId = nextId();
    const assistantId = nextId();
    setTurns((prev) => [
      ...prev,
      { id: userId, role: "user", content: utterance },
      { id: assistantId, role: "assistant", content: "", pending: true },
    ]);
    if (override === undefined) setInput("");
    setBusy(true);

    try {
      const sid = await ensureSession();
      const res = await fetch("/api/live-teacher/turn", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ sessionId: sid, utterance }),
      });

      if (!res.ok) {
        if (res.status === 402) {
          const body = await res.json().catch(() => ({}));
          // Three different 402s now reach here, so this must DISCRIMINATE
          // rather than fall through. It used to read
          // `upgradeRequired ? "subscription" : "byok"` — a binary, which meant
          // any 402 that was not the subscription one rendered "add your
          // Anthropic key". Once the add-on gate landed that told an unentitled
          // workspace to go and provision a key it already had, and left the
          // real blocker invisible. Match ADDON_REQUIRED explicitly and keep
          // byok as the last resort.
          setGate(
            body?.upgradeRequired
              ? "subscription"
              : body?.code === "ADDON_REQUIRED"
                ? "addon"
                : "byok",
          );
          setTurns((prev) =>
            prev.filter((t) => t.id !== assistantId && t.id !== userId),
          );
          return;
        }
        if (res.status === 401) {
          // Session expired mid-inspection. Surface a clear path back rather
          // than a dead-end "could not answer", and preserve the typed question
          // in the input so it survives the sign-in round-trip.
          setGate("session");
          setInput(utterance);
          setTurns((prev) =>
            prev.filter((t) => t.id !== assistantId && t.id !== userId),
          );
          return;
        }
        throw new Error("The Live Teacher could not answer. Please try again.");
      }

      let latest = "";
      const toolCalls: LiveTeacherToolCall[] = [];
      await streamTurn(res, (event) => {
        if (event.type === "token") {
          latest = event.content;
          patchTurn(assistantId, { content: event.content });
        } else if (event.type === "tool_call") {
          toolCalls.push({
            id: event.id,
            toolName: event.toolName,
            ok: event.ok,
            result: event.result,
            error: event.error,
          });
          patchTurn(assistantId, { toolCalls: [...toolCalls] });
        } else if (event.type === "tool_proposal") {
          setProposals((prev) => [
            ...prev,
            { id: event.id, toolName: event.toolName, args: event.args },
          ]);
        } else if (event.type === "done") {
          patchTurn(assistantId, {
            clauseRefs: event.clauseRefs,
            confidence: event.confidence,
            utteranceId: event.utteranceId,
            pending: false,
          });
          if (speakReplies && latest) speak(latest);
        } else if (event.type === "error") {
          patchTurn(assistantId, {
            content: "Sorry — something went wrong mid-answer.",
            pending: false,
          });
        }
      });
    } catch (e) {
      // F7: a dead-zone property drops the request before it reaches the server.
      // Don't let the question vanish behind a generic error — remove the un-sent
      // turns, restore the typed text to the input, and say so explicitly so the
      // tech can resend once back online. (Full queue-and-replay is out of scope.)
      if (typeof navigator !== "undefined" && navigator.onLine === false) {
        setTurns((prev) =>
          prev.filter((t) => t.id !== assistantId && t.id !== userId),
        );
        setInput(utterance);
        setError(
          "You're offline — your question wasn't sent. Try again when you're back online.",
        );
        return;
      }
      // Preserve the assistant turn if it already shows real state — streamed
      // content OR a persisted tool action. Dropping it would hide a reading
      // that was actually logged server-side and invite the tech to re-enter it
      // (a duplicate). Only discard an empty placeholder.
      setTurns((prev) =>
        prev.flatMap((t) => {
          if (t.id !== assistantId) return [t];
          if (t.content || (t.toolCalls && t.toolCalls.length > 0)) {
            return [{ ...t, pending: false }];
          }
          return [];
        }),
      );
      setError(e instanceof Error ? e.message : "Something went wrong.");
    } finally {
      setBusy(false);
    }
  }, [input, busy, ensureSession, patchTurn, speakReplies, speak]);

  const confirmHazard = useCallback(async (proposal: LiveTeacherProposal) => {
    const say = (problem: string) =>
      setHazardProblems((prev) => ({ ...prev, [proposal.id]: problem }));
    setConfirming((prev) => new Set(prev).add(proposal.id));
    say("");
    try {
      // The server writes from its stored proposal — we send only the id.
      const res = await fetch("/api/live-teacher/hazard/confirm", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ toolCallId: proposal.id }),
      });
      const body = await res.json().catch(() => null);
      if (!res.ok) {
        // Trying these again gives the same answer, so say what it is.
        const why = [404, 409, 422].includes(res.status) ? apiErrorMessage(body) : null;
        throw new Error(why ?? "Could not record the hazard. Please try again.");
      }
      const { incidentId, hazard } = body?.data ?? {};
      if (!isSavedHazard(incidentId, hazard)) {
        // Cut short. Asking again never records a second one, and says what is saved.
        throw new Error(
          "The hazard was sent, but the answer did not arrive. Confirm it again to see what was recorded.",
        );
      }
      setProposals((prev) => prev.filter((p) => p.id !== proposal.id));
      // As it is saved, which can have been corrected since it was proposed.
      const h = summariseHazardProposal(hazard);
      setTurns((prev) => [
        ...prev,
        {
          id: nextId(),
          role: "assistant",
          content: `Recorded: ${h.hazardType} hazard${h.severity ? ` (${h.severity})` : ""}${h.location ? ` at ${h.location}` : ""}.`,
        },
      ]);
    } catch (e) {
      say(e instanceof Error ? e.message : "Something went wrong.");
    } finally {
      setConfirming((prev) => new Set([...prev].filter((id) => id !== proposal.id)));
    }
  }, []);

  const dismissProposal = useCallback((id: string) => {
    setProposals((prev) => prev.filter((p) => p.id !== id));
  }, []);

  const handleOverride = useCallback(
    async (turnId: string, utteranceId: string, reason: string) => {
      setError(null);
      try {
        const res = await fetch("/api/live-teacher/utterance/override", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ utteranceId, reason }),
        });
        if (!res.ok) {
          throw new Error("Could not record the override. Please try again.");
        }
        patchTurn(turnId, { overridden: true, overrideReason: reason });
      } catch (e) {
        setError(e instanceof Error ? e.message : "Something went wrong.");
      }
    },
    [patchTurn],
  );

  // RA-7051: Whisper transcript drops into the input; the tech reviews it and
  // taps Ask. We never auto-send — the tech stays the decision-maker.
  const handleTranscript = useCallback((text: string) => {
    const t = text.trim();
    if (!t) return;
    setInput((prev) => (prev ? `${prev} ${t}` : t));
  }, []);

  const handleWhisperUnavailable = useCallback(() => {
    setWhisperUnavailable(true);
  }, []);

  const toggleMic = useCallback(() => {
    if (listening) {
      recognitionRef.current?.stop();
      return;
    }
    const Ctor = getRecognitionCtor();
    if (!Ctor) return;
    const rec = new Ctor();
    rec.lang = jurisdiction === "NZ" ? "en-NZ" : "en-AU";
    rec.interimResults = false;
    rec.continuous = false;
    rec.onresult = (e) => {
      const transcript = e.results?.[0]?.[0]?.transcript ?? "";
      if (transcript) setInput((prev) => (prev ? `${prev} ${transcript}` : transcript));
    };
    rec.onend = () => setListening(false);
    rec.onerror = () => setListening(false);
    recognitionRef.current = rec;
    setListening(true);
    rec.start();
  }, [listening, jurisdiction]);

  return (
    <Card className="flex flex-col gap-3 p-4">
      <div className="flex items-start justify-between gap-2">
        <div>
          <h2 className="text-base font-semibold text-neutral-900 dark:text-white">
            Live Teacher{" "}
            <span className="align-middle text-xs font-medium text-brand-bronze dark:text-brand-gold">
              Preview
            </span>
          </h2>
          <p className="text-xs text-neutral-500 dark:text-slate-400">
            Grounded in Australian restoration standards. Answers cite the clause;
            you stay the decision-maker.
          </p>
        </div>
        {ttsSupported && (
          <label className="flex items-center gap-1.5 text-xs text-neutral-500 dark:text-slate-400">
            <input
              type="checkbox"
              checked={speakReplies}
              onChange={(e) => setSpeakReplies(e.target.checked)}
              className="h-3.5 w-3.5"
            />
            Read replies aloud
          </label>
        )}
      </div>

      {gate === "subscription" && (
        <Card className="border-amber-300 bg-amber-50/60 p-3 dark:border-amber-800/50 dark:bg-amber-900/10">
          <p className="text-sm text-neutral-700 dark:text-slate-200">
            Live Teacher needs an active RestoreAssist subscription.
          </p>
          <Button
            size="sm"
            className="mt-2"
            onClick={() => router.push("/dashboard/pricing")}
          >
            View plans
          </Button>
        </Card>
      )}

      {gate === "addon" && (
        <Card className="border-amber-300 bg-amber-50/60 p-3 dark:border-amber-800/50 dark:bg-amber-900/10">
          <p className="text-sm text-neutral-700 dark:text-slate-200">
            Margot is an add-on to your plan. Enable it to ask standards
            questions on site and write findings straight into the job.
          </p>
          <Button
            size="sm"
            className="mt-2"
            onClick={() => router.push("/dashboard/addons")}
          >
            Enable Margot
          </Button>
        </Card>
      )}

      {gate === "byok" && (
        <Card className="border-amber-300 bg-amber-50/60 p-3 dark:border-amber-800/50 dark:bg-amber-900/10">
          <p className="text-sm text-neutral-700 dark:text-slate-200">
            Live Teacher uses your workspace&rsquo;s own AI key: Anthropic, or
            OpenRouter with the model of your choice. Add one to continue.
          </p>
          <Button
            size="sm"
            className="mt-2"
            onClick={() => router.push("/dashboard/settings/ai-providers")}
          >
            Add an AI key
          </Button>
        </Card>
      )}

      {gate === "session" && (
        <Card className="border-amber-300 bg-amber-50/60 p-3 dark:border-amber-800/50 dark:bg-amber-900/10">
          <p className="text-sm text-neutral-700 dark:text-slate-200">
            Session expired — please sign in again to continue.
          </p>
          <Button
            size="sm"
            className="mt-2"
            onClick={() => router.push("/login")}
          >
            Sign in
          </Button>
        </Card>
      )}

      <div className="rounded-xl border border-neutral-200 dark:border-slate-700/60">
        <TranscriptStream turns={turns} onOverride={handleOverride} />
      </div>

      {proposals.map((proposal) => {
        const hazard = summariseHazardProposal(proposal.args);
        return (
          <Card
            key={proposal.id}
            className="border-red-300 bg-red-50/60 p-3 dark:border-red-800/50 dark:bg-red-900/10"
          >
            <div className="flex flex-col gap-1">
              <span className="text-[11px] font-medium uppercase tracking-wider text-red-600 dark:text-red-400">
                Confirm WHS hazard
              </span>
              <span className="text-sm font-medium capitalize text-neutral-900 dark:text-white">
                {hazard.hazardType}
                {hazard.severity ? ` — ${hazard.severity}` : ""}
              </span>
              {hazard.location && (
                <span className="text-xs text-neutral-600 dark:text-slate-300">
                  Location: {hazard.location}
                </span>
              )}
              {hazard.controls.length > 0 && (
                <ul className="mt-0.5 list-disc pl-4 text-xs text-neutral-600 dark:text-slate-300">
                  {hazard.controls.map((control, i) => (
                    <li key={i}>{control}</li>
                  ))}
                </ul>
              )}
              <p className="mt-1 text-xs text-neutral-500 dark:text-slate-400">
                The Live Teacher flagged this. It is not recorded until you
                confirm.
              </p>
              {hazardProblems[proposal.id] && (
                <p role="alert" className="text-sm text-red-600 dark:text-red-400">
                  {hazardProblems[proposal.id]}
                </p>
              )}
              <div className="mt-1 flex gap-2">
                <Button
                  type="button"
                  size="sm"
                  onClick={() => void confirmHazard(proposal)}
                  disabled={confirming.has(proposal.id)}
                >
                  {confirming.has(proposal.id) ? "Recording…" : "Confirm & record"}
                </Button>
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  onClick={() => dismissProposal(proposal.id)}
                  disabled={confirming.has(proposal.id)}
                >
                  Dismiss
                </Button>
              </div>
            </div>
          </Card>
        );
      })}

      {error && (
        <p role="alert" className="text-sm text-red-600 dark:text-red-400">
          {error}
        </p>
      )}

      <div className="flex items-end gap-2">
        {/* RA-7051: Whisper push-to-talk is primary; on a 402 it falls back to
            the browser Web Speech mic so every workspace has a working mic. */}
        {!whisperUnavailable ? (
          <VoiceNoteButton
            onTranscript={handleTranscript}
            onUnavailable={handleWhisperUnavailable}
            maxSeconds={30}
            compact
            inspectionId={inspectionId}
            fieldLabel="live-teacher"
          />
        ) : micSupported ? (
          <Button
            type="button"
            variant={listening ? "default" : "outline"}
            size="sm"
            aria-pressed={listening}
            aria-label={listening ? "Stop listening" : "Start voice input"}
            onClick={toggleMic}
            className={cn(listening && "animate-pulse")}
          >
            {listening ? "Listening" : "Speak"}
          </Button>
        ) : (
          // Neither Whisper (no workspace OpenAI key) nor the browser Web Speech
          // mic (iPad Safari / Firefox) is available. Never leave an empty mic
          // area — tell the tech to type, and where to enable voice.
          <p className="max-w-[14rem] text-xs text-neutral-500 dark:text-slate-400">
            Voice unavailable on this device — type your question below. To
            enable voice notes, add an OpenAI key in Workspace Settings, AI
            Providers.
          </p>
        )}
        <Textarea
          value={input}
          onChange={(e) => setInput(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Enter" && !e.shiftKey) {
              e.preventDefault();
              void send();
            }
          }}
          placeholder="Ask about classification, drying, scope, or S500 guidance…"
          aria-label="Ask the Live Teacher"
          rows={2}
          className="flex-1 resize-none"
        />
        <Button
          type="button"
          onClick={() => void send()}
          disabled={busy || input.trim().length === 0}
        >
          {busy ? "Asking…" : "Ask"}
        </Button>
      </div>

      {/* Margot room walk (founder, 17/12/2026): one tap and Margot names the
          next room on the plan and what it still needs, read aloud so a tech
          with an earpiece can keep working. Ask again after each room. */}
      <Button
        type="button"
        variant="outline"
        onClick={() => void send(ROOM_WALK_UTTERANCE)}
        disabled={busy}
      >
        Walk the rooms
      </Button>

      {/* Live, hands-free voice on the workspace's own Gemini key (earpiece). */}
      <LiveVoiceButton inspectionId={inspectionId} />
    </Card>
  );
}
