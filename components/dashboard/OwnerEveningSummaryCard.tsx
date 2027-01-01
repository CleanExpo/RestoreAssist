"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";

interface SummaryData {
  script: string;
  openJobs: number;
  movedToday: number;
  stuck: number;
  withGaps: number;
}

/**
 * "Tonight's summary" for the business owner (founder, 17/12/2026): open jobs,
 * what moved today, what is stuck, what is missing. The counts always show and
 * "Read" opens the full text, and on a computer the card is one line, so the
 * home page stays short. "Play" speaks it on
 * the workspace's own ElevenLabs key when the VOICE add-on and a key are set up,
 * and otherwise says plainly why it can't.
 *
 * Owner-only: the route answers 403 to anyone else, and the card then renders
 * nothing, so it is safe to mount for every role.
 */
export function OwnerEveningSummaryCard() {
  const [data, setData] = useState<SummaryData | null>(null);
  const [hidden, setHidden] = useState(false);
  const [open, setOpen] = useState(false);
  const [playing, setPlaying] = useState(false);
  const [voiceNote, setVoiceNote] = useState<string | null>(null);
  const audioUrl = useRef<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    fetch("/api/owner-summary")
      .then(async (res) => {
        if (!res.ok) {
          if (!cancelled) setHidden(true);
          return;
        }
        const body = (await res.json()) as { data?: SummaryData };
        if (!cancelled && body.data) setData(body.data);
      })
      .catch(() => {
        if (!cancelled) setHidden(true);
      });
    return () => {
      cancelled = true;
      if (audioUrl.current) URL.revokeObjectURL(audioUrl.current);
    };
  }, []);

  const play = useCallback(async () => {
    setVoiceNote(null);
    setPlaying(true);
    try {
      const res = await fetch("/api/owner-summary?format=audio");
      if (!res.ok) {
        const body = (await res.json().catch(() => ({}))) as {
          error?: string | { message?: string };
          code?: string;
        };
        const message =
          typeof body.error === "string"
            ? body.error
            : body.code === "ADDON_REQUIRED"
              ? "Spoken summaries need the Voice add-on."
              : "The spoken summary isn't available right now.";
        setVoiceNote(message);
        return;
      }
      const blob = await res.blob();
      if (audioUrl.current) URL.revokeObjectURL(audioUrl.current);
      audioUrl.current = URL.createObjectURL(blob);
      await new Audio(audioUrl.current).play();
    } catch {
      setVoiceNote("The spoken summary isn't available right now.");
    } finally {
      setPlaying(false);
    }
  }, []);

  if (hidden || !data) return null;

  return (
    <Card className="p-4 md:gap-2 md:border-0 md:bg-transparent md:p-0 md:shadow-none" aria-labelledby="owner-summary-title">
      <div className="flex items-start justify-between gap-3 md:items-center">
        <div className="md:flex md:items-baseline md:gap-3">
          <h2 id="owner-summary-title" className="text-base font-semibold">
            Tonight&rsquo;s summary
          </h2>
          <p className="text-xs text-muted-foreground">
            {data.openJobs} open · {data.movedToday} moved today · {data.stuck} stuck ·{" "}
            {data.withGaps} with something missing
          </p>
        </div>
        <div className="flex shrink-0 gap-2">
          <Button
            type="button"
            size="sm"
            className="md:h-7"
            variant="outline"
            aria-expanded={open}
            aria-controls="owner-summary-text"
            onClick={() => setOpen((shown) => !shown)}
          >
            {open ? "Hide" : "Read"}
          </Button>
          <Button type="button" size="sm" className="md:h-7" onClick={() => void play()} disabled={playing}>
            {playing ? "Preparing…" : "Play"}
          </Button>
        </div>
      </div>
      <p id="owner-summary-text" hidden={!open} className="mt-3 text-sm leading-relaxed md:mt-0">{data.script}</p>
      {voiceNote && (
        <p role="status" className="mt-2 text-xs text-muted-foreground md:mt-0">
          {voiceNote}
        </p>
      )}
    </Card>
  );
}
