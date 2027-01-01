"use client";

/**
 * SketchSelectionPanel — context-sensitive panel that appears when an object
 * is selected on the canvas. Lives in document flow beside the canvas
 * (not sticky/fixed/absolute over the drawing surface).
 *
 * Exposes room type, label, colour, opacity, and stroke controls.
 */

import { useEffect, useRef, useState } from "react";
import { cn } from "@/lib/utils";
import { Trash2, X, AlertTriangle, Lock, Unlock } from "lucide-react";
import { evaluateWhsGate } from "@/lib/anz/whs-gate";
import {
  asbestosJurisdictionFromSketchCountry,
  formatSketchBuildingContextLabel,
} from "@/lib/sketch/sketch-building-context";
import { classifyCover, type DamageCause } from "@/lib/nz/nhcover";
import { parseMetresInput } from "@/lib/sketch/room-defaults";
import {
  measuredAreaFromInput,
  measurementAgreesWithDrawnArea,
  type RoomMeasurementInput,
} from "@/lib/sketch/ai-suggested-confirm";
import { ROOM_COLORS } from "@/lib/sketch/room-colors";
import { VoiceNoteButton } from "@/components/voice/voice-note-button";
import { VoiceFieldSuggestionList } from "@/components/voice/voice-field-suggestions";
import type { ListedVoiceSuggestion } from "@/components/voice/voice-field-suggestions";
import {
  acceptVoiceSuggestion,
  rejectVoiceSuggestion,
  suggestionsFromMapping,
} from "@/lib/services/ai/voice-field-suggestions";
import {
  mapVoiceTranscriptToFields,
  type VoiceFieldMapping,
} from "@/lib/services/ai/voice-to-fields";
import toast from "react-hot-toast";
import {
  CEILING_HEIGHT_RANGE_TEXT,
  MAX_CEILING_HEIGHT_M,
  MIN_CEILING_HEIGHT_M,
  isSaneCeilingHeightM,
} from "@/lib/sketch/ceiling-height";

/** Queue tag for voice notes recorded against the selected room. */
export const SKETCH_ROOM_VOICE_FIELD = "sketch-room";

/** Browser Web Speech handle. Present on Chrome, Edge and Safari. */
interface RoomSpeechRecognition {
  lang: string;
  interimResults: boolean;
  continuous: boolean;
  onresult:
    | ((e: { results: ArrayLike<ArrayLike<{ transcript: string }>> }) => void)
    | null;
  onend: (() => void) | null;
  onerror: ((event?: { error?: string }) => void) | null;
  start: () => void;
  stop: () => void;
  abort?: () => void;
}

function getRecognitionCtor(): (new () => RoomSpeechRecognition) | null {
  if (typeof window === "undefined") return null;
  const w = window as unknown as {
    SpeechRecognition?: new () => RoomSpeechRecognition;
    webkitSpeechRecognition?: new () => RoomSpeechRecognition;
  };
  return w.SpeechRecognition ?? w.webkitSpeechRecognition ?? null;
}

type RoomVoiceSuggestion = ListedVoiceSuggestion & { roomId: string };

const NZ_CAUSES: { id: DamageCause; label: string }[] = [
  { id: "earthquake", label: "Earthquake" },
  { id: "landslip", label: "Landslip" },
  { id: "volcanic", label: "Volcanic" },
  { id: "hydrothermal", label: "Hydrothermal" },
  { id: "tsunami", label: "Tsunami" },
  { id: "fire_natural", label: "Fire (from natural hazard)" },
  { id: "storm", label: "Storm" },
  { id: "flood", label: "Flood" },
  { id: "other", label: "Other / accidental" },
];

export interface SelectedObject {
  id: string;
  type: string;
  label?: string;
  fill?: string;
  stroke?: string;
  opacity?: number;
  /** ANZ material slug assigned to this element (spec §5.1). */
  materialSlug?: string;
  /** Recorded WHS pathway note for this element, if any (spec §5.3). */
  whsPathwayNote?: string;
  /** NZ damage cause for NHCover routing (spec §5.5). */
  cause?: DamageCause;
  /** S500 water category assigned to the area (spec §5.2). */
  waterCategory?: "cat1" | "cat2" | "cat3";
  /**
   * Geometry provenance (RA-6760 / RA-7611).
   * `underlay_reference` = imported plan / pending LiDAR.
   * `ai_suggested` = Vision / cloud AI rooms pending confirm.
   * Both are excluded from measured quantities until a technician confirms
   * them; `operator_measured` = technician-drawn or confirmed.
   */
  provenance?: "operator_measured" | "underlay_reference" | "ai_suggested";
  /** RA-7091 — present when geometry came from RoomPlan LiDAR. */
  captureAdapter?:
    | "manual"
    | "roomplan"
    | "cloud_ai"
    | "underlay_import"
    | "homeowner";
  /** Number of recorded RoomPlan corrections (label/confirm/geometry). */
  correctionCount?: number;
  /** Wall length or room length (metres) for typed dimension edit. */
  lengthM?: number;
  /** Room width or opening width (metres). */
  widthM?: number;
  /** RA-8233 — drawn room area (m²) a technician measurement must match. */
  areaM2?: number;
  /** magicplan-style dimension lock — typed dims survive later nudges. */
  dimLocked?: boolean;
  /** Door / window / missing when type === "opening". */
  openingKind?: "door" | "window" | "missing";
  /** Wall stroke thickness in metres (rooms / walls). */
  wallThicknessM?: number;
  /** Room ceiling height in metres. */
  ceilingHeightM?: number;
  /**
   * Voice-note ACM latch (raise-only). Set when an accepted voice material
   * has isPotentialAcm. A later non-ACM accept must not clear it.
   */
  voiceRaisedAcm?: boolean;
  /**
   * RA-7655 — room polygon rehydrated after Fabric 7 dropped its `data`.
   * Technician must re-enter name, material and water category.
   */
  detailsLost?: boolean;
}

export interface MaterialOption {
  slug: string;
  name: string;
  isPotentialAcm: boolean;
}

export interface SketchSelectionPanelProps {
  selected: SelectedObject | null;
  /** ANZ materials library (from /api/materials) for the picker. */
  materials?: MaterialOption[];
  /** Property build year — drives the WHS asbestos gate (pre-2004 = at risk). */
  propertyYearBuilt?: number;
  /**
   * Photo-AI WHS latch (RA-7613). When true, strip-out is gated even if the
   * selected material is not itself ACM — AI can raise this and cannot clear it.
   */
  aiRaisedAcm?: boolean;
  /** Jurisdiction — AU (NCC) or NZ (NHCover). Default AU. */
  country?: "AU" | "NZ";
  /** Guided (homeowner) mode — hide technician-only compliance controls. */
  guided?: boolean;
  onLabelChange?: (id: string, label: string) => void;
  onColorChange?: (id: string, fill: string, stroke: string) => void;
  onOpacityChange?: (id: string, opacity: number) => void;
  onMaterialChange?: (id: string, slug: string) => void;
  onRecordWhsPathway?: (id: string, note: string) => void;
  onCountryChange?: (country: "AU" | "NZ") => void;
  onCauseChange?: (id: string, cause: DamageCause) => void;
  onWaterCategoryChange?: (
    id: string,
    category: "cat1" | "cat2" | "cat3",
  ) => void;
  /**
   * Promote reference (AI/imported) geometry to operator_measured (RA-6760).
   * RA-8233: for an AI-suggested room the technician's on-site measurement
   * is passed; the Confirm button stays disabled until one is entered.
   */
  onConfirmProvenance?: (
    id: string,
    measurement?: Omit<RoomMeasurementInput, "fabricObjectId">,
  ) => void;
  /** RA-7091 — exclude a RoomPlan room from measured quantities. */
  onExcludeRoomPlan?: (id: string) => void;
  /**
   * Typed L×W (rooms) / length (walls) / width (openings). Values are metres.
   * Pass null for a field to leave it unchanged.
   */
  onDimensionsChange?: (
    id: string,
    dims: { lengthM?: number; widthM?: number },
  ) => void;
  /** Toggle dimension lock (magicplan assemble-safe measurements). */
  onDimLockChange?: (id: string, locked: boolean) => void;
  /** Wall thickness (metres) for room/wall stroke + rematerialize bands. */
  onWallThicknessChange?: (id: string, metres: number) => void;
  /** Room ceiling height (metres). */
  onCeilingHeightChange?: (id: string, metres: number | null) => void;
  /** Enter room-scoped moisture map (crop guides + pins). */
  onMapRoomMoisture?: (id: string) => void;
  /** Inspection this room belongs to — tags a queued voice note. */
  inspectionId?: string;
  /**
   * Persist the raise-only voice ACM latch on the room. Callers must set it
   * true and must not clear it from a later voice accept.
   */
  onVoiceAcmRaised?: (id: string) => void;
  onDelete?: (id: string) => void;
  onDeselect?: () => void;
  className?: string;
}

export function SketchSelectionPanel({
  selected,
  materials,
  propertyYearBuilt,
  aiRaisedAcm = false,
  country = "AU",
  guided = false,
  onLabelChange,
  onColorChange,
  onOpacityChange,
  onMaterialChange,
  onRecordWhsPathway,
  onCountryChange,
  onCauseChange,
  onWaterCategoryChange,
  onConfirmProvenance,
  onExcludeRoomPlan,
  onDimensionsChange,
  onDimLockChange,
  onWallThicknessChange,
  onCeilingHeightChange,
  onMapRoomMoisture,
  onDelete,
  onDeselect,
  inspectionId = "unassigned",
  onVoiceAcmRaised,
  className,
}: SketchSelectionPanelProps) {
  const [pathwayDraft, setPathwayDraft] = useState("");
  const [suggestions, setSuggestions] = useState<RoomVoiceSuggestion[]>([]);
  const [skippedByRoom, setSkippedByRoom] = useState<Record<string, string>>(
    {},
  );
  const [voiceLatch, setVoiceLatch] = useState(false);
  const suggestionSeq = useRef(0);
  const selectedId = selected?.id;
  // All of these stay above the early return so the rules of hooks hold when
  // nothing is selected.
  const [whisperUnavailable, setWhisperUnavailable] = useState(false);
  const [listening, setListening] = useState(false);
  const [micSupported, setMicSupported] = useState(false);
  const [speechError, setSpeechError] = useState<string | null>(null);
  const recognitionRef = useRef<RoomSpeechRecognition | null>(null);
  const roomAtStartRef = useRef<string | null>(null);
  const [detailsLostDismissed, setDetailsLostDismissed] = useState(false);
  // RA-8233 — technician's on-site measurement for an AI-suggested room.
  const [measuredLength, setMeasuredLength] = useState("");
  const [measuredWidth, setMeasuredWidth] = useState("");
  const [measuredArea, setMeasuredArea] = useState("");

  useEffect(() => {
    // The persisted latch lives on the room. Drop only the local raise so a
    // different room does not inherit it. Keep suggestions: each card names
    // the room it was recorded in and is shown only while that room is open.
    setVoiceLatch(false);
    setDetailsLostDismissed(false);
  }, [selectedId]);

  // RA-8233 — a measurement belongs to one Confirm of one room. Clear it when
  // the room changes or its provenance changes (confirmed, or put back to
  // AI-suggested by an edit), so an old entry is never re-sent.
  const selectedProvenance = selected?.provenance;
  useEffect(() => {
    setMeasuredLength("");
    setMeasuredWidth("");
    setMeasuredArea("");
  }, [selectedId, selectedProvenance]);

  useEffect(() => {
    setMicSupported(getRecognitionCtor() !== null);
  }, []);

  useEffect(() => {
    return () => {
      const rec = recognitionRef.current;
      recognitionRef.current = null;
      if (!rec) return;
      rec.onresult = null;
      rec.onend = null;
      rec.onerror = null;
      if (typeof rec.abort === "function") rec.abort();
      else rec.stop();
    };
  }, []);

  if (!selected) return null;

  // RA-8233 — an AI-suggested room needs an on-site measurement before
  // Confirm. The same helpers decide on the server, so the button and the
  // API agree on what qualifies.
  const isHomeownerCapture = selected.captureAdapter === "homeowner";
  const needsMeasurement =
    (selected.provenance === "ai_suggested" &&
      selected.captureAdapter !== "roomplan") ||
    (selected.provenance === "underlay_reference" && isHomeownerCapture);
  const measurementEntry: Omit<RoomMeasurementInput, "fabricObjectId"> = {};
  // Area is m², so the feet-and-inches parsing used for lengths does not apply.
  const areaEntry =
    measuredArea.trim() !== "" && Number.isFinite(Number(measuredArea.trim()))
      ? Number(measuredArea.trim())
      : null;
  if (areaEntry !== null && areaEntry > 0) {
    measurementEntry.measuredAreaM2 = areaEntry;
  } else {
    const lengthEntry = parseMetresInput(measuredLength);
    const widthEntry = parseMetresInput(measuredWidth);
    if (lengthEntry !== null) measurementEntry.lengthM = lengthEntry;
    if (widthEntry !== null) measurementEntry.widthM = widthEntry;
  }
  const measuredM2 = measuredAreaFromInput({
    fabricObjectId: selected.id,
    ...measurementEntry,
  });
  const measurementMismatch =
    measuredM2 !== null &&
    typeof selected.areaM2 === "number" &&
    !measurementAgreesWithDrawnArea(measuredM2, selected.areaM2);
  const measurementReady =
    measuredM2 !== null &&
    (typeof selected.areaM2 !== "number" || !measurementMismatch);

  const showDetailsLost = selected.detailsLost === true && !detailsLostDismissed;
  const noteRoomDetailsEdited = () => {
    if (selected.detailsLost) setDetailsLostDismissed(true);
  };

  const isRoom = selected.type === "room" || selected.type === "polygon";
  const isText = selected.type === "text_label" || selected.type === "i-text";
  const isLine = selected.type === "wall" || selected.type === "line";
  const isOpening = selected.type === "opening";

  const commitDim = (field: "lengthM" | "widthM", raw: string) => {
    const parsed = parseMetresInput(raw);
    if (parsed === null) {
      toast.error("Enter a valid length (e.g. 3.86 or 12'8\")");
      return;
    }
    onDimensionsChange?.(selected.id, { [field]: parsed });
  };

  const selectedMaterial = materials?.find(
    (m) => m.slug === selected.materialSlug,
  );
  // WHS asbestos gate (spec §5.3): suspected ACM blocks strip-out scope until a
  // pathway is recorded. Photo AI and an accepted voice material can raise the
  // same gate; neither can clear it — only a recorded WHS pathway does.
  const voiceRaisedAcm = selected.voiceRaisedAcm === true || voiceLatch;
  const suspectedAcm =
    selectedMaterial?.isPotentialAcm === true ||
    aiRaisedAcm === true ||
    voiceRaisedAcm;

  function handleMappedFields(
    mapping: VoiceFieldMapping,
    context?: { roomId?: string },
  ) {
    const roomId = context?.roomId ?? selectedId;
    if (!roomId) return;
    const next = suggestionsFromMapping(mapping).map((suggestion) => ({
      ...suggestion,
      key: `voice-${suggestionSeq.current++}`,
      roomId,
    }));
    if (next.length === 0) {
      setSkippedByRoom((prev) => ({
        ...prev,
        [roomId]:
          "This voice note was transcribed. Mapping onto the room was skipped.",
      }));
      return;
    }
    setSkippedByRoom((prev) => {
      if (!prev[roomId]) return prev;
      const rest = { ...prev };
      delete rest[roomId];
      return rest;
    });
    setSuggestions((prev) => [...prev, ...next]);
  }

  function acceptSuggestion(
    suggestion: ListedVoiceSuggestion & { roomId?: string },
  ) {
    const roomId = suggestion.roomId;
    if (!roomId) return;
    const snapshot = {
      materialSlug: selected?.materialSlug,
      waterCategory: selected?.waterCategory,
      lengthM: selected?.lengthM,
      widthM: selected?.widthM,
      voiceRaisedAcm,
      whsPathwayNote: selected?.whsPathwayNote,
    };
    const { job } = acceptVoiceSuggestion(
      snapshot,
      suggestion,
      propertyYearBuilt,
    );
    if (suggestion.kind === "material" && job.materialSlug) {
      noteRoomDetailsEdited();
      onMaterialChange?.(roomId, job.materialSlug);
    } else if (suggestion.kind === "waterCategory" && job.waterCategory) {
      noteRoomDetailsEdited();
      onWaterCategoryChange?.(roomId, job.waterCategory);
    } else if (suggestion.kind === "dimensions") {
      onDimensionsChange?.(roomId, {
        ...(job.lengthM != null ? { lengthM: job.lengthM } : {}),
        ...(job.widthM != null ? { widthM: job.widthM } : {}),
      });
    }
    if (job.voiceRaisedAcm === true && snapshot.voiceRaisedAcm !== true) {
      setVoiceLatch(true);
      onVoiceAcmRaised?.(roomId);
    }
    setSuggestions((prev) => prev.filter((item) => item.key !== suggestion.key));
  }

  function rejectSuggestion(suggestion: ListedVoiceSuggestion) {
    rejectVoiceSuggestion({
      materialSlug: selected?.materialSlug,
      waterCategory: selected?.waterCategory,
      lengthM: selected?.lengthM,
      widthM: selected?.widthM,
      voiceRaisedAcm,
      whsPathwayNote: selected?.whsPathwayNote,
    });
    setSuggestions((prev) => prev.filter((item) => item.key !== suggestion.key));
  }

  function toggleRoomSpeech() {
    if (listening) {
      recognitionRef.current?.stop();
      return;
    }
    const Ctor = getRecognitionCtor();
    if (!Ctor || !selected) return;
    const roomAtStart = selected.id;
    roomAtStartRef.current = roomAtStart;
    const rec = new Ctor();
    rec.lang = "en-AU";
    rec.interimResults = false;
    rec.continuous = false;
    rec.onresult = (e) => {
      const transcript = e.results[0]?.[0]?.transcript ?? "";
      const roomId = roomAtStartRef.current ?? roomAtStart;
      if (!transcript.trim() || !roomId) return;
      handleMappedFields(mapVoiceTranscriptToFields(transcript), { roomId });
    };
    rec.onend = () => setListening(false);
    rec.onerror = (event) => {
      setListening(false);
      // stop() ends cleanly. abort() reports "aborted" and is not a failure
      // the technician needs to read.
      if (event?.error === "aborted") return;
      setSpeechError("Microphone blocked or no speech heard.");
    };
    recognitionRef.current = rec;
    setSpeechError(null);
    setListening(true);
    rec.start();
  }
  const whs = suspectedAcm
    ? evaluateWhsGate({
        isPotentialAcm: true,
        propertyYearBuilt,
        jurisdiction: asbestosJurisdictionFromSketchCountry(country),
        action: "strip_out",
        whsPathwayNote: selected.whsPathwayNote,
      })
    : null;

  return (
    <div
      className={cn(
        // In-flow chrome — never sticky/fixed/absolute over the canvas (RA-7543).
        "relative shrink-0 w-56 max-h-full overflow-y-auto",
        "bg-brand-navy/95 backdrop-blur-sm border border-white/10 rounded-xl shadow-2xl",
        "p-3 space-y-2.5 text-sm text-white",
        className,
      )}
      data-testid="sketch-selection-panel"
      data-sketch-chrome="in-flow"
      onPointerDown={(e) => e.stopPropagation()}
    >
      {/* Header */}
      <div className="flex items-center justify-between">
        <span className="text-xs font-semibold text-white/50 uppercase tracking-wide">
          {isRoom
            ? "Room"
            : isText
              ? "Label"
              : isLine
                ? "Wall"
                : isOpening
                  ? selected.openingKind === "window"
                    ? "Window"
                    : selected.openingKind === "missing"
                      ? "Missing wall"
                      : "Door"
                  : "Object"}
        </span>
        <button
          type="button"
          onClick={onDeselect}
          className="flex items-center justify-center min-w-11 min-h-11 -mr-2 text-white/30 hover:text-white/60 transition-colors"
          aria-label="Deselect"
        >
          <X size={14} />
        </button>
      </div>

      {/* Provenance — AI-suggested / imported / LiDAR-pending geometry is
          excluded from measured quantities until a technician confirms it
          (RA-6760 / RA-7091 / RA-7611). */}
      {showDetailsLost && (
        <div
          role="alert"
          className="rounded-lg border border-amber-500/40 bg-amber-500/10 p-2"
        >
          <div className="flex items-start gap-1.5 text-xs text-amber-200">
            <AlertTriangle size={14} className="mt-0.5 shrink-0" />
            <span>
              This room lost its details on an earlier save. Re-enter its name,
              material and water category.
            </span>
          </div>
        </div>
      )}

      {(selected.provenance === "underlay_reference" ||
        selected.provenance === "ai_suggested") && (
        <div
          role="alert"
          className="rounded-lg border border-amber-500/40 bg-amber-500/10 p-2 space-y-2"
        >
          <div className="flex items-start gap-1.5 text-xs text-amber-200">
            <AlertTriangle size={14} className="mt-0.5 shrink-0" />
            <span>
              {selected.captureAdapter === "roomplan"
                ? "LiDAR scan — correct the room on the canvas if needed, then confirm before it counts toward measured quantities."
                : isHomeownerCapture
                  ? "Homeowner self-capture — excluded from measured quantities until you measure each room on site and confirm."
                  : selected.provenance === "ai_suggested"
                    ? "AI-suggested geometry — excluded from measured quantities until confirmed."
                    : "Reference geometry (imported) — excluded from measured quantities until confirmed."}
            </span>
          </div>
          {(selected.captureAdapter === "roomplan" ||
            selected.provenance === "ai_suggested") &&
            (selected.correctionCount ?? 0) > 0 && (
              <p className="text-[10px] text-amber-200/80 pl-5">
                {selected.correctionCount} correction
                {selected.correctionCount === 1 ? "" : "s"} recorded
              </p>
            )}
          {needsMeasurement && (
            <fieldset className="space-y-1.5 pl-5">
              <legend className="text-[10px] text-amber-200/90">
                {isHomeownerCapture
                  ? "Measure this room on site. Homeowner-drawn sizes are not billed."
                  : "Measure this room on site. AI dimensions are not billed."}
              </legend>
              <div className="flex gap-1.5">
                <label
                  className="flex-1 text-[10px] text-white/60"
                  htmlFor={`${selected.id}-meas-l`}
                >
                  Measured length (m)
                  <input
                    id={`${selected.id}-meas-l`}
                    type="text"
                    inputMode="decimal"
                    autoComplete="off"
                    value={measuredLength}
                    onChange={(e) => setMeasuredLength(e.target.value)}
                    className="mt-0.5 w-full min-h-11 rounded-md bg-white/5 border border-white/10 px-2 text-xs text-white"
                  />
                </label>
                <label
                  className="flex-1 text-[10px] text-white/60"
                  htmlFor={`${selected.id}-meas-w`}
                >
                  Measured width (m)
                  <input
                    id={`${selected.id}-meas-w`}
                    type="text"
                    inputMode="decimal"
                    autoComplete="off"
                    value={measuredWidth}
                    onChange={(e) => setMeasuredWidth(e.target.value)}
                    className="mt-0.5 w-full min-h-11 rounded-md bg-white/5 border border-white/10 px-2 text-xs text-white"
                  />
                </label>
              </div>
              <label
                className="block text-[10px] text-white/60"
                htmlFor={`${selected.id}-meas-a`}
              >
                Or measured floor area (m²), for irregular rooms
                <input
                  id={`${selected.id}-meas-a`}
                  type="text"
                  inputMode="decimal"
                  autoComplete="off"
                  value={measuredArea}
                  onChange={(e) => setMeasuredArea(e.target.value)}
                  aria-describedby={
                    measurementMismatch
                      ? `${selected.id}-meas-mismatch`
                      : undefined
                  }
                  className="mt-0.5 w-full min-h-11 rounded-md bg-white/5 border border-white/10 px-2 text-xs text-white"
                />
              </label>
              {measurementMismatch && (
                <p
                  id={`${selected.id}-meas-mismatch`}
                  role="alert"
                  className="text-[10px] text-amber-200"
                >
                  The measured area does not match the drawn room
                  {typeof selected.areaM2 === "number"
                    ? ` (${selected.areaM2.toFixed(2)} m²)`
                    : ""}
                  . Correct the room on the canvas, then confirm.
                </p>
              )}
              {measuredM2 !== null && measurementReady && (
                <p className="text-[10px] text-emerald-200/90 pl-0.5">
                  On-site area: {measuredM2.toFixed(2)} m²
                  {typeof selected.areaM2 === "number"
                    ? ` (drawn ${selected.areaM2.toFixed(2)} m²)`
                    : ""}
                </p>
              )}
            </fieldset>
          )}
          <button
            type="button"
            disabled={needsMeasurement && !measurementReady}
            onClick={() =>
              needsMeasurement
                ? measurementReady &&
                  onConfirmProvenance?.(selected.id, measurementEntry)
                : onConfirmProvenance?.(selected.id)
            }
            className="w-full min-h-11 py-1.5 rounded-lg bg-emerald-500/20 text-emerald-100 border border-emerald-500/30 hover:bg-emerald-500/30 transition-colors text-xs font-medium disabled:opacity-40 disabled:cursor-not-allowed"
          >
            {selected.captureAdapter === "roomplan"
              ? "Confirm LiDAR measurement"
              : isHomeownerCapture
                ? "Confirm homeowner room measurement"
                : selected.provenance === "ai_suggested"
                  ? "Confirm AI-suggested measurement"
                  : "Confirm measurement"}
          </button>
          {needsMeasurement && !measurementReady && (
            <p className="text-[10px] text-amber-200/80 pl-1">
              Enter on-site dimensions above to enable Confirm.
            </p>
          )}
          {selected.captureAdapter === "roomplan" && onExcludeRoomPlan && (
            <button
              type="button"
              onClick={() => onExcludeRoomPlan(selected.id)}
              className="w-full min-h-11 py-1.5 rounded-lg bg-white/5 text-white/70 border border-white/10 hover:bg-white/10 transition-colors text-xs font-medium"
            >
              Exclude from measured area
            </button>
          )}
        </div>
      )}

      {selected.captureAdapter === "roomplan" &&
        selected.provenance === "operator_measured" && (
          <div className="space-y-2">
            <div className="rounded-lg border border-emerald-500/30 bg-emerald-500/10 px-2 py-1.5 text-[10px] text-emerald-100/90">
              LiDAR measurement confirmed
              {(selected.correctionCount ?? 0) > 0
                ? ` · ${selected.correctionCount} correction${selected.correctionCount === 1 ? "" : "s"}`
                : ""}
            </div>
            {onExcludeRoomPlan && (
              <button
                type="button"
                onClick={() => onExcludeRoomPlan(selected.id)}
                className="w-full min-h-11 py-1.5 rounded-lg bg-white/5 text-white/70 border border-white/10 hover:bg-white/10 transition-colors text-xs font-medium"
              >
                Exclude from measured area
              </button>
            )}
          </div>
        )}

      {selected.provenance === "operator_measured" &&
        selected.captureAdapter === "cloud_ai" && (
          <div className="rounded-lg border border-emerald-500/30 bg-emerald-500/10 px-2 py-1.5 text-[10px] text-emerald-100/90">
            AI-suggested measurement confirmed
            {(selected.correctionCount ?? 0) > 0
              ? ` · ${selected.correctionCount} correction${selected.correctionCount === 1 ? "" : "s"}`
              : ""}
          </div>
        )}

      {selected.provenance === "operator_measured" &&
        selected.captureAdapter === "homeowner" && (
          <div
            role="status"
            className="rounded-lg border border-emerald-500/30 bg-emerald-500/10 px-2 py-1.5 text-[10px] text-emerald-100/90"
          >
            Homeowner room measurement confirmed on site
          </div>
        )}

      {isRoom && !guided && onMapRoomMoisture && (
        <button
          type="button"
          onClick={() => onMapRoomMoisture(selected.id)}
          className="w-full min-h-11 py-1.5 rounded-lg bg-brand-harbour-500/15 text-brand-harbour-50 border border-brand-harbour-400/35 hover:bg-brand-harbour-500/25 transition-colors text-xs font-medium"
        >
          Map moisture in this room
        </button>
      )}

      {/* Label input (rooms + text) */}
      {(isRoom || isText) && (
        <div>
          <label className="block text-xs text-white/50 mb-1">Label</label>
          <input
            type="text"
            defaultValue={selected.label ?? ""}
            onBlur={(e) => {
              noteRoomDetailsEdited();
              onLabelChange?.(selected.id, e.target.value);
            }}
            onKeyDown={(e) => {
              if (e.key === "Enter") {
                noteRoomDetailsEdited();
                onLabelChange?.(
                  selected.id,
                  (e.target as HTMLInputElement).value,
                );
              }
            }}
            className="w-full px-2 py-1.5 rounded-lg bg-white/10 border border-white/10 text-white placeholder:text-white/30 text-sm focus:outline-none focus:ring-1 focus:ring-brand-harbour-400"
            placeholder="Room name…"
          />
        </div>
      )}

      {/* Typed dimensions + lock (rooms / walls / openings) */}
      {(isRoom || isLine || isOpening) && (
        <div className="space-y-1.5">
          <div className="flex items-center justify-between">
            <span className="text-xs text-white/50">
              {isOpening ? "Opening width" : isRoom ? "Size (L × W)" : "Length"}
            </span>
            <button
              type="button"
              onClick={() =>
                onDimLockChange?.(selected.id, !selected.dimLocked)
              }
              aria-pressed={selected.dimLocked === true}
              title={
                selected.dimLocked
                  ? "Unlock dimension — canvas resize can change it"
                  : "Lock dimension — typed value stays put"
              }
              className={cn(
                "inline-flex items-center gap-1 min-h-11 px-2 rounded-md border text-[11px]",
                selected.dimLocked
                  ? "bg-amber-500/15 border-amber-400/40 text-amber-100"
                  : "border-white/10 text-white/50 hover:text-white/80",
              )}
            >
              {selected.dimLocked ? <Lock size={12} /> : <Unlock size={12} />}
              {selected.dimLocked ? "Locked" : "Lock"}
            </button>
          </div>
          {isRoom && (
            <div className="grid grid-cols-2 gap-1.5">
              <div>
                <label className="block text-[10px] text-white/40 mb-0.5">
                  Length (m)
                </label>
                <input
                  key={`L-${selected.id}-${selected.lengthM ?? ""}`}
                  type="text"
                  inputMode="decimal"
                  defaultValue={
                    selected.lengthM != null ? String(selected.lengthM) : ""
                  }
                  disabled={selected.dimLocked}
                  onBlur={(e) => commitDim("lengthM", e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === "Enter")
                      commitDim(
                        "lengthM",
                        (e.target as HTMLInputElement).value,
                      );
                  }}
                  className="w-full px-2 py-1.5 rounded-lg bg-white/10 border border-white/10 text-white text-sm tabular-nums focus:outline-none focus:ring-1 focus:ring-brand-harbour-400 disabled:opacity-50"
                  placeholder="3.86"
                />
              </div>
              <div>
                <label className="block text-[10px] text-white/40 mb-0.5">
                  Width (m)
                </label>
                <input
                  key={`W-${selected.id}-${selected.widthM ?? ""}`}
                  type="text"
                  inputMode="decimal"
                  defaultValue={
                    selected.widthM != null ? String(selected.widthM) : ""
                  }
                  disabled={selected.dimLocked}
                  onBlur={(e) => commitDim("widthM", e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === "Enter")
                      commitDim("widthM", (e.target as HTMLInputElement).value);
                  }}
                  className="w-full px-2 py-1.5 rounded-lg bg-white/10 border border-white/10 text-white text-sm tabular-nums focus:outline-none focus:ring-1 focus:ring-brand-harbour-400 disabled:opacity-50"
                  placeholder="3.86"
                />
              </div>
            </div>
          )}
          {isLine && (
            <input
              key={`wallL-${selected.id}-${selected.lengthM ?? ""}`}
              type="text"
              inputMode="decimal"
              defaultValue={
                selected.lengthM != null ? String(selected.lengthM) : ""
              }
              disabled={selected.dimLocked}
              onBlur={(e) => commitDim("lengthM", e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter")
                  commitDim("lengthM", (e.target as HTMLInputElement).value);
              }}
              className="w-full px-2 py-1.5 rounded-lg bg-white/10 border border-white/10 text-white text-sm tabular-nums focus:outline-none focus:ring-1 focus:ring-brand-harbour-400 disabled:opacity-50"
              placeholder="Length in metres"
              aria-label="Wall length in metres"
            />
          )}
          {isOpening && (
            <input
              key={`openW-${selected.id}-${selected.widthM ?? ""}`}
              type="text"
              inputMode="decimal"
              defaultValue={
                selected.widthM != null ? String(selected.widthM) : ""
              }
              disabled={selected.dimLocked}
              onBlur={(e) => commitDim("widthM", e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter")
                  commitDim("widthM", (e.target as HTMLInputElement).value);
              }}
              className="w-full px-2 py-1.5 rounded-lg bg-white/10 border border-white/10 text-white text-sm tabular-nums focus:outline-none focus:ring-1 focus:ring-brand-harbour-400 disabled:opacity-50"
              placeholder="Width in metres"
              aria-label="Opening width in metres"
            />
          )}
          <p className="text-[10px] text-white/35 leading-snug">
            Tip: type metres or feet-inches (12&apos;8&quot;). Lock before
            nudging nearby rooms.
          </p>
        </div>
      )}

      {/* Wall thickness (rooms + walls) — rematerialize stroke width */}
      {(isRoom || isLine) && (
        <div>
          <label className="block text-xs text-white/50 mb-1">
            Wall thickness (m)
          </label>
          <input
            key={`thick-${selected.id}-${selected.wallThicknessM ?? ""}`}
            type="text"
            inputMode="decimal"
            defaultValue={
              selected.wallThicknessM != null
                ? String(selected.wallThicknessM)
                : "0.11"
            }
            onBlur={(e) => {
              const parsed = parseMetresInput(e.target.value);
              if (parsed === null || parsed <= 0) {
                toast.error("Enter thickness in metres (e.g. 0.11)");
                return;
              }
              onWallThicknessChange?.(selected.id, parsed);
            }}
            onKeyDown={(e) => {
              if (e.key === "Enter") {
                const parsed = parseMetresInput(
                  (e.target as HTMLInputElement).value,
                );
                if (parsed === null || parsed <= 0) {
                  toast.error("Enter thickness in metres (e.g. 0.11)");
                  return;
                }
                onWallThicknessChange?.(selected.id, parsed);
              }
            }}
            className="w-full px-2 py-1.5 rounded-lg bg-white/10 border border-white/10 text-white text-sm tabular-nums focus:outline-none focus:ring-1 focus:ring-brand-harbour-400"
            aria-label="Wall thickness in metres"
          />
        </div>
      )}

      {isRoom && (
        <div>
          <label className="block text-xs text-white/50 mb-1">
            Ceiling height (m, {MIN_CEILING_HEIGHT_M}–{MAX_CEILING_HEIGHT_M})
          </label>
          <input
            key={`ceil-${selected.id}-${selected.ceilingHeightM ?? ""}`}
            type="text"
            inputMode="decimal"
            defaultValue={selected.ceilingHeightM ?? ""}
            onBlur={(e) => {
              const raw = e.target.value.trim();
              if (raw === e.target.defaultValue) return;
              if (!raw) {
                onCeilingHeightChange?.(selected.id, null);
                return;
              }
              const parsed = parseMetresInput(raw);
              if (!isSaneCeilingHeightM(parsed)) {
                e.target.value = e.target.defaultValue;
                toast.error(`Ceiling height must be ${CEILING_HEIGHT_RANGE_TEXT} (e.g. 2.7)`);
                return;
              }
              onCeilingHeightChange?.(selected.id, parsed);
            }}
            onKeyDown={(e) => {
              if (e.key === "Enter") {
                e.preventDefault();
                e.currentTarget.blur();
              }
            }}
            className="w-full px-2 py-1.5 rounded-lg bg-white/10 border border-white/10 text-white text-sm tabular-nums focus:outline-none focus:ring-1 focus:ring-brand-harbour-400"
            placeholder="e.g. 2.7"
            aria-label={`Ceiling height in metres, ${CEILING_HEIGHT_RANGE_TEXT}`}
            title={`Allowed: ${CEILING_HEIGHT_RANGE_TEXT}`}
          />
          {selected.ceilingHeightM != null && !isSaneCeilingHeightM(selected.ceilingHeightM) && (
            <p role="status" className="mt-1 text-xs text-amber-300">
              Height outside 1.8–8 m: walls not charged. Enter a new height or clear it.
            </p>
          )}
        </div>
      )}

      {/* Room colour picker */}
      {isRoom && (
        <div>
          <label className="block text-xs text-white/50 mb-1.5">Colour</label>
          <div className="flex flex-wrap gap-1.5">
            {ROOM_COLORS.map((c) => (
              <button
                key={c.stroke}
                type="button"
                title={c.label}
                aria-label={`Colour: ${c.label}`}
                onClick={() => onColorChange?.(selected.id, c.fill, c.stroke)}
                className={cn(
                  "w-11 h-11 rounded-lg border-2 transition-all",
                  selected.stroke === c.stroke
                    ? "border-white scale-110"
                    : "border-transparent hover:scale-105",
                )}
                style={{ backgroundColor: c.stroke }}
              />
            ))}
          </div>
        </div>
      )}

      {/* Opacity (rooms) */}
      {isRoom && (
        <div>
          <div className="flex justify-between text-xs text-white/50 mb-1">
            <span>Opacity</span>
            <span className="tabular-nums">
              {Math.round((selected.opacity ?? 1) * 100)}%
            </span>
          </div>
          <input
            type="range"
            min={0.05}
            max={1}
            step={0.05}
            defaultValue={selected.opacity ?? 1}
            onInput={(e) =>
              onOpacityChange?.(
                selected.id,
                parseFloat((e.target as HTMLInputElement).value),
              )
            }
            className="w-full accent-brand-harbour-400"
          />
        </div>
      )}

      {/* Voice note — suggestions for this room. Nothing is written until Accept. */}
      {!guided && isRoom && (
        <div className="space-y-1.5">
          {!whisperUnavailable ? (
            <VoiceNoteButton
              onTranscript={() => {
                /* The transcript is not a job field. Suggestions arrive via onMappedFields. */
              }}
              onMappedFields={handleMappedFields}
              onUnavailable={() => setWhisperUnavailable(true)}
              compact
              inspectionId={inspectionId}
              fieldLabel={SKETCH_ROOM_VOICE_FIELD}
              roomId={selected.id}
            />
          ) : micSupported ? (
            <div className="space-y-1">
              <button
                type="button"
                aria-pressed={listening}
                onClick={toggleRoomSpeech}
                className={cn(
                  "w-full min-h-11 rounded-lg border px-2 text-xs font-medium transition-colors",
                  listening
                    ? "border-rose-500/40 bg-rose-500/20 text-rose-100"
                    : "border-white/15 bg-white/10 text-white hover:bg-white/15",
                )}
              >
                {listening ? "Stop" : "Speak"}
              </button>
              {speechError && (
                <p role="alert" className="text-xs text-rose-200">
                  {speechError}
                </p>
              )}
              <p className="text-[11px] leading-snug text-white/60">
                The browser&apos;s own speech service turns speech into text
                (Chrome sends the audio to Google).
              </p>
            </div>
          ) : (
            <p className="text-xs leading-snug text-amber-200">
              Voice notes are not available in this browser. Add an OpenAI key
              in Workspace Settings, AI Providers, or use Chrome, Edge or
              Safari.
            </p>
          )}
          {skippedByRoom[selected.id] && (
            <p className="text-xs text-amber-200">{skippedByRoom[selected.id]}</p>
          )}
          <VoiceFieldSuggestionList
            suggestions={suggestions.filter(
              (item) => item.roomId === selected.id,
            )}
            currentWaterCategory={selected.waterCategory}
            onAccept={acceptSuggestion}
            onReject={rejectSuggestion}
          />
        </div>
      )}

      {!guided && (isRoom || isLine) && (
        <p
          data-testid="sketch-building-context"
          className="text-xs text-white/55 rounded-md border border-white/10 bg-white/5 px-2 py-1.5"
        >
          {formatSketchBuildingContextLabel(
            propertyYearBuilt,
            asbestosJurisdictionFromSketchCountry(country),
          )}
        </p>
      )}

      {/* ANZ material picker (rooms + walls) */}
      {!guided && (isRoom || isLine) && materials && materials.length > 0 && (
        <div>
          <label
            htmlFor="sketch-material"
            className="block text-xs text-white/50 mb-1"
          >
            Material
          </label>
          <select
            id="sketch-material"
            value={selected.materialSlug ?? ""}
            onChange={(e) => {
              noteRoomDetailsEdited();
              onMaterialChange?.(selected.id, e.target.value);
            }}
            className="w-full px-2 py-1.5 rounded-lg bg-white/10 border border-white/10 text-white text-sm focus:outline-none focus:ring-1 focus:ring-brand-harbour-400"
          >
            <option value="" className="text-black">
              Select material…
            </option>
            {materials.map((m) => (
              <option key={m.slug} value={m.slug} className="text-black">
                {m.name}
              </option>
            ))}
          </select>
        </div>
      )}

      {/* S500 water category (rooms) */}
      {!guided && isRoom && (
        <div>
          <label
            htmlFor="sketch-water-category"
            className="block text-xs text-white/50 mb-1"
          >
            Water category (S500)
          </label>
          <select
            id="sketch-water-category"
            value={selected.waterCategory ?? ""}
            onChange={(e) => {
              noteRoomDetailsEdited();
              onWaterCategoryChange?.(
                selected.id,
                e.target.value as "cat1" | "cat2" | "cat3",
              );
            }}
            className="w-full px-2 py-1.5 rounded-lg bg-white/10 border border-white/10 text-white text-sm focus:outline-none focus:ring-1 focus:ring-brand-harbour-400"
          >
            <option value="" className="text-black">
              Select category…
            </option>
            <option value="cat1" className="text-black">
              Category 1 — Clean
            </option>
            <option value="cat2" className="text-black">
              Category 2 — Grey
            </option>
            <option value="cat3" className="text-black">
              Category 3 — Black
            </option>
          </select>
        </div>
      )}

      {/* WHS asbestos gate */}
      {!guided && whs?.blocked && (
        <div
          role="alert"
          className="rounded-lg border border-rose-500/40 bg-rose-500/10 p-2 space-y-2"
        >
          <div className="flex items-start gap-1.5 text-xs text-destructive">
            <AlertTriangle size={14} className="mt-0.5 shrink-0" />
            <span>
              Suspected asbestos (ACM) — strip-out scope is blocked until a WHS
              pathway is recorded.
            </span>
          </div>
          <input
            type="text"
            value={pathwayDraft}
            onChange={(e) => setPathwayDraft(e.target.value)}
            placeholder="WHS pathway (friable/non-friable, licensed removal, sampling)…"
            className="w-full px-2 py-1.5 rounded-lg bg-white/10 border border-white/10 text-white placeholder:text-white/30 text-xs focus:outline-none focus:ring-1 focus:ring-rose-400"
          />
          <button
            type="button"
            onClick={() => onRecordWhsPathway?.(selected.id, pathwayDraft)}
            className="w-full min-h-11 py-1.5 rounded-lg bg-rose-500/20 text-rose-100 border border-rose-500/30 hover:bg-rose-500/30 transition-colors text-xs font-medium"
          >
            Record WHS pathway
          </button>
        </div>
      )}
      {!guided && whs && !whs.blocked && (
        <div className="rounded-lg border border-amber-500/30 bg-amber-500/10 p-2 text-xs text-amber-200 flex items-start gap-1.5">
          <AlertTriangle size={14} className="mt-0.5 shrink-0" />
          <span>ACM pathway recorded — strip-out permitted.</span>
        </div>
      )}

      {/* Jurisdiction (AU/NZ) + NHCover routing (spec §5.5) */}
      {!guided && (
        <div>
          <div className="flex items-center gap-1.5 text-xs">
            <span className="text-white/50">Jurisdiction</span>
            {(["AU", "NZ"] as const).map((c) => (
              <button
                key={c}
                type="button"
                onClick={() => onCountryChange?.(c)}
                className={cn(
                  "inline-flex items-center justify-center min-w-11 min-h-11 px-2 rounded-md border text-xs",
                  country === c
                    ? "bg-brand-harbour-500/20 border-brand-harbour-400 text-brand-harbour-200"
                    : "border-white/10 text-white/50 hover:text-white/80",
                )}
              >
                {c}
              </button>
            ))}
          </div>
          {country === "NZ" && isRoom && (
            <div className="mt-2 space-y-1.5">
              <label htmlFor="nz-cause" className="block text-xs text-white/50">
                Damage cause (NHCover)
              </label>
              <select
                id="nz-cause"
                value={selected.cause ?? ""}
                onChange={(e) =>
                  onCauseChange?.(selected.id, e.target.value as DamageCause)
                }
                className="w-full px-2 py-1.5 rounded-lg bg-white/10 border border-white/10 text-white text-sm focus:outline-none focus:ring-1 focus:ring-brand-harbour-400"
              >
                <option value="" className="text-black">
                  Select cause…
                </option>
                {NZ_CAUSES.map((c) => (
                  <option key={c.id} value={c.id} className="text-black">
                    {c.label}
                  </option>
                ))}
              </select>
              {selected.cause &&
                (() => {
                  const b = classifyCover(selected.cause, "building");
                  const l = classifyCover(selected.cause, "land");
                  return (
                    <div className="text-xs rounded-lg border border-white/10 bg-white/5 p-2 space-y-0.5">
                      <div>
                        Building:{" "}
                        <span
                          className={
                            b.covered ? "text-success" : "text-amber-300"
                          }
                        >
                          {b.covered ? "NHCover" : "Private insurer"}
                        </span>
                      </div>
                      <div>
                        Land:{" "}
                        <span
                          className={
                            l.covered ? "text-success" : "text-white/50"
                          }
                        >
                          {l.covered ? "NHCover" : "private"}
                        </span>
                      </div>
                    </div>
                  );
                })()}
            </div>
          )}
        </div>
      )}

      {/* Delete */}
      <button
        type="button"
        onClick={() => onDelete?.(selected.id)}
        className="w-full min-h-11 flex items-center justify-center gap-1.5 py-1.5 rounded-lg text-rose-400 border border-rose-500/20 hover:bg-rose-500/10 transition-colors text-xs font-medium"
      >
        <Trash2 size={12} />
        Delete
      </button>
    </div>
  );
}
