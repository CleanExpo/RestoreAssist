"use client";

/**
 * Build my floor plan: type or dictate each room and its size, see the plan
 * laid out live, then place it on the canvas in one tap.
 *
 * Sizes are never invented. A room written without a size is listed for the
 * technician to finish; an area-only room is drawn square and flagged.
 */

import { useId, useMemo, useState } from "react";
import {
  ChromeAlertTriangle,
  ChromeArrowLeft,
  ChromeDoor,
  ChromePlus,
  ChromeRuler,
  ChromeSparkle,
  ChromeSpinner,
} from "@/components/brand/chrome-icons";
import { cn } from "@/lib/utils";
import { parseRoomList, type RoomZone } from "@/lib/sketch/room-list-parser";
import {
  autoLayoutRooms,
  DEFAULT_CEILING_HEIGHT_M,
  openingSegment,
  type AutoLayoutResult,
} from "@/lib/sketch/auto-layout";

export interface SketchAutoPlanBuilderProps {
  /** Pre-filled list built from rooms already on the inspection. */
  seedText?: string;
  seedCount?: number;
  building?: boolean;
  onBuild: (layout: AutoLayoutResult) => void;
  onBack: () => void;
}

const EXAMPLE =
  "Kitchen 4.2x3.6\nDining 3.6x3.6\nLounge 5x4.5 h2.7\nHallway 9x1.2\nMaster 4.2x3.6\nEnsuite 2.4x1.8\nBed 2 3x3\nBathroom 2.7x2.1";

const HEIGHT_CHOICES = [2.4, 2.55, 2.7];

const ZONE_STYLE: Record<RoomZone, { fill: string; chip: string; label: string }> = {
  living: { fill: "fill-sky-400/18", chip: "bg-sky-400/15 text-sky-100", label: "Living" },
  kitchen: { fill: "fill-amber-400/18", chip: "bg-amber-400/15 text-amber-100", label: "Kitchen" },
  wet: { fill: "fill-indigo-300/22", chip: "bg-indigo-300/15 text-indigo-100", label: "Wet area" },
  sleep: { fill: "fill-emerald-400/16", chip: "bg-emerald-400/15 text-emerald-100", label: "Bedroom" },
  circulation: { fill: "fill-slate-300/12", chip: "bg-slate-300/15 text-slate-100", label: "Hallway" },
  service: { fill: "fill-zinc-400/16", chip: "bg-zinc-400/15 text-zinc-100", label: "Service" },
  outdoor: { fill: "fill-lime-300/12", chip: "bg-lime-300/15 text-lime-100", label: "Outdoor" },
  other: { fill: "fill-violet-300/14", chip: "bg-violet-300/15 text-violet-100", label: "Other" },
};

function fmt(n: number): string {
  return Number.isInteger(n) ? String(n) : n.toFixed(2).replace(/0$/, "");
}

/** A to-scale preview of the planned layout, doors shown as wall gaps. */
function LayoutPreview({ layout }: { layout: AutoLayoutResult }) {
  const pad = 0.4;
  const vb = `${-pad} ${-pad} ${layout.widthM + pad * 2} ${layout.depthM + pad * 2}`;
  const byIndex = new Map(layout.rooms.map((r) => [r.index, r] as const));
  const fontSize = Math.max(0.28, Math.min(0.42, layout.widthM / 40));
  return (
    <svg
      viewBox={vb}
      className="w-full max-h-64"
      role="img"
      aria-label={`Floor plan preview: ${layout.rooms.length} rooms, ${layout.openings.length} doors and openings`}
    >
      {layout.rooms.map((r) => (
        <g key={r.index}>
          <rect
            x={r.x}
            y={r.y}
            width={r.w}
            height={r.d}
            className={cn(ZONE_STYLE[r.zone].fill, "stroke-white/75")}
            strokeWidth={0.11}
          />
          <text
            x={r.x + r.w / 2}
            y={r.y + r.d / 2}
            textAnchor="middle"
            dominantBaseline="middle"
            className="fill-white/85"
            fontSize={Math.min(fontSize, r.w / 5, r.d / 2.2)}
          >
            {r.name}
          </text>
        </g>
      ))}
      {layout.openings.map((o, i) => {
        const host = byIndex.get(o.hostIndex);
        if (!host) return null;
        const seg = openingSegment(host, o.hostEdge, o.t, o.widthM);
        return (
          <line
            key={i}
            x1={seg.a.x}
            y1={seg.a.y}
            x2={seg.b.x}
            y2={seg.b.y}
            stroke="#0E1518"
            strokeWidth={0.2}
            strokeLinecap="butt"
          />
        );
      })}
    </svg>
  );
}

export function SketchAutoPlanBuilder({
  seedText,
  seedCount = 0,
  building = false,
  onBuild,
  onBack,
}: SketchAutoPlanBuilderProps) {
  const textId = useId();
  const heightId = useId();
  const [text, setText] = useState("");
  const [heightM, setHeightM] = useState(DEFAULT_CEILING_HEIGHT_M);

  const parsed = useMemo(() => parseRoomList(text), [text]);
  const layout = useMemo(
    () =>
      parsed.rooms.length
        ? autoLayoutRooms(parsed.rooms, { defaultHeightM: heightM })
        : null,
    [parsed.rooms, heightM],
  );
  const doors = layout?.openings.filter((o) => o.kind === "door").length ?? 0;
  const gaps = (layout?.openings.length ?? 0) - doors;
  const squared = parsed.rooms.filter((r) => r.shapeAssumed).map((r) => r.name);

  return (
    <div className="space-y-4">
      <div className="flex items-start gap-3">
        <button
          type="button"
          onClick={onBack}
          className="mt-0.5 flex h-9 w-9 shrink-0 items-center justify-center rounded-lg border border-white/12 text-white/70 hover:bg-white/5"
          aria-label="Back to start options"
        >
          <ChromeArrowLeft size={16} />
        </button>
        <div className="space-y-1">
          <h2 className="text-lg font-semibold text-white tracking-tight">
            Build my floor plan
          </h2>
          <p className="text-sm text-white/55 leading-relaxed">
            List each room and its size, one per line. RestoreAssist lays out
            the plan, joins shared walls and adds the doors. Drag rooms to fine
            tune; your sizes never change.
          </p>
        </div>
      </div>

      <div className="grid gap-4 md:grid-cols-[minmax(0,1fr)_minmax(0,1.1fr)]">
        <div className="space-y-3">
          <div className="flex flex-wrap gap-2">
            {seedText && seedCount > 0 && (
              <button
                type="button"
                onClick={() => setText(seedText)}
                className="inline-flex min-h-9 items-center gap-1.5 rounded-lg bg-brand-cta/20 border border-brand-harbour-light/40 px-3 text-xs font-medium text-white hover:bg-brand-cta/30"
              >
                <ChromePlus size={14} />
                Use the {seedCount} room{seedCount === 1 ? "" : "s"} on this job
              </button>
            )}
            {!text && (
              <button
                type="button"
                onClick={() => setText(EXAMPLE)}
                className="inline-flex min-h-9 items-center rounded-lg border border-white/12 px-3 text-xs text-white/70 hover:bg-white/5"
              >
                Show an example
              </button>
            )}
          </div>

          <label htmlFor={textId} className="sr-only">
            Rooms and sizes
          </label>
          <textarea
            id={textId}
            value={text}
            onChange={(e) => setText(e.target.value)}
            rows={9}
            spellCheck={false}
            autoCapitalize="sentences"
            placeholder={"Kitchen 4.2x3.6\nLounge 5 by 4.5\nBed 2 3000x3200\nEnsuite 2.4x1.8 h2.7"}
            className="w-full resize-y rounded-xl border border-white/12 bg-black/30 px-3 py-2.5 font-mono text-sm leading-relaxed text-white placeholder:text-white/30 focus:border-brand-harbour-light focus:outline-none"
          />
          <p className="text-[11px] leading-snug text-white/45">
            Metres (4.2x3.6) or millimetres (4200x3600). Add a ceiling height
            with h2.7. Dictation from the keyboard microphone works too.
          </p>

          <div className="space-y-1.5">
            <label
              htmlFor={heightId}
              className="text-xs font-medium uppercase tracking-wide text-white/50"
            >
              Ceiling height when not given
            </label>
            <div className="flex items-center gap-2">
              {HEIGHT_CHOICES.map((h) => (
                <button
                  key={h}
                  type="button"
                  onClick={() => setHeightM(h)}
                  aria-pressed={heightM === h}
                  className={cn(
                    "min-h-9 rounded-lg border px-3 text-xs tabular-nums",
                    heightM === h
                      ? "border-brand-harbour-light bg-brand-cta/25 text-white"
                      : "border-white/12 text-white/65 hover:bg-white/5",
                  )}
                >
                  {h} m
                </button>
              ))}
              <input
                id={heightId}
                type="number"
                inputMode="decimal"
                min={1.8}
                max={6}
                step={0.05}
                value={heightM}
                onChange={(e) => {
                  const v = parseFloat(e.target.value);
                  if (Number.isFinite(v) && v >= 1.8 && v <= 6) setHeightM(v);
                }}
                className="w-20 min-h-9 rounded-lg border border-white/12 bg-black/30 px-2 text-xs tabular-nums text-white"
              />
            </div>
          </div>
        </div>

        <div className="space-y-3">
          <div className="min-h-40 rounded-xl border border-white/10 bg-black/40 p-3">
            {layout ? (
              <LayoutPreview layout={layout} />
            ) : (
              <div className="flex h-40 flex-col items-center justify-center gap-2 text-center text-xs text-white/40">
                <ChromeSparkle size={20} className="text-brand-harbour-light" />
                The plan appears here as you type.
              </div>
            )}
          </div>

          {layout && (
            <div className="flex flex-wrap gap-x-4 gap-y-1 text-xs text-white/70 tabular-nums">
              <span className="inline-flex items-center gap-1">
                <ChromeRuler size={13} /> {layout.rooms.length} room
                {layout.rooms.length === 1 ? "" : "s"} · {fmt(layout.totalAreaM2)} m²
              </span>
              <span className="inline-flex items-center gap-1">
                <ChromeDoor size={13} /> {doors} door{doors === 1 ? "" : "s"}
                {gaps > 0 ? ` · ${gaps} open-plan` : ""}
              </span>
            </div>
          )}

          {parsed.rooms.length > 0 && (
            <ul className="max-h-36 space-y-1 overflow-y-auto pr-1" aria-label="Rooms read from the list">
              {parsed.rooms.map((r, i) => (
                <li
                  key={`${r.name}-${i}`}
                  className="flex items-center justify-between gap-2 rounded-lg bg-white/4 px-2.5 py-1.5 text-xs"
                >
                  <span className="flex min-w-0 items-center gap-2">
                    <span className={cn("rounded px-1.5 py-0.5 text-[10px]", ZONE_STYLE[r.zone].chip)}>
                      {ZONE_STYLE[r.zone].label}
                    </span>
                    <span className="truncate text-white">{r.name}</span>
                  </span>
                  <span
                    className={cn(
                      "shrink-0 tabular-nums",
                      r.shapeAssumed ? "text-amber-300" : "text-white/60",
                    )}
                  >
                    {fmt(r.lengthM)} × {fmt(r.widthM)} m
                    {r.heightM != null ? ` · h ${fmt(r.heightM)}` : ""}
                  </span>
                </li>
              ))}
            </ul>
          )}

          {(parsed.needsSize.length > 0 ||
            parsed.problems.length > 0 ||
            squared.length > 0 ||
            (layout?.noAccess.length ?? 0) > 0) && (
            <div role="status" className="space-y-1 rounded-xl border border-amber-400/25 bg-amber-500/8 p-2.5 text-[11px] leading-snug text-amber-50/90">
              {parsed.needsSize.length > 0 && (
                <p className="flex gap-1.5">
                  <ChromeAlertTriangle size={13} className="mt-px shrink-0 text-amber-300" />
                  Add a size for {parsed.needsSize.join(", ")}. Rooms without a
                  size are left out.
                </p>
              )}
              {squared.length > 0 && (
                <p className="flex gap-1.5">
                  <ChromeAlertTriangle size={13} className="mt-px shrink-0 text-amber-300" />
                  Only an area was given for {squared.join(", ")}, so{" "}
                  {squared.length === 1 ? "it is" : "they are"} drawn square.
                  Replace with length x width for the true shape.
                </p>
              )}
              {parsed.problems.map((p) => (
                <p key={p} className="flex gap-1.5">
                  <ChromeAlertTriangle size={13} className="mt-px shrink-0 text-amber-300" />
                  {p}
                </p>
              ))}
              {layout && layout.noAccess.length > 0 && (
                <p className="flex gap-1.5">
                  <ChromeDoor size={13} className="mt-px shrink-0 text-amber-300" />
                  No sensible door was found for {layout.noAccess.join(", ")}.
                  Add one with the Door tool.
                </p>
              )}
            </div>
          )}
        </div>
      </div>

      <div className="flex gap-2">
        <button
          type="button"
          onClick={onBack}
          className="min-h-11 px-4 rounded-xl border border-white/12 text-sm text-white/70 hover:bg-white/5"
        >
          Back
        </button>
        <button
          type="button"
          onClick={() => layout && onBuild(layout)}
          disabled={!layout || building}
          className="flex flex-1 items-center justify-center gap-2 min-h-11 rounded-xl bg-brand-cta text-white text-sm font-semibold hover:bg-brand-cta-hover disabled:opacity-40 disabled:cursor-not-allowed"
        >
          {building ? <ChromeSpinner size={15} className="animate-spin" /> : <ChromeSparkle size={15} />}
          {building
            ? "Building plan…"
            : layout
              ? `Build floor plan · ${layout.rooms.length} room${layout.rooms.length === 1 ? "" : "s"}`
              : "Build floor plan"}
        </button>
      </div>
    </div>
  );
}
