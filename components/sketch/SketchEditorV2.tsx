"use client";

/**
 * SketchEditorV2 — RA2-V2 orchestrator
 *
 * Replaces SketchEditor.tsx with a composable, tablet-first editor.
 * Architecture:
 *   - SketchCanvas         → Fabric.js base (SSR-safe via dynamic import)
 *   - SketchDockToolbar    → in-flow tool dock (does not overlay the canvas)
 *   - SketchFloorTabs      → multi-floor switcher with safe-save
 *   - SketchSelectionPanel → context-sensitive property panel
 *   - SketchMoistureLayer  → React DOM moisture pin overlay
 *   - SketchDamageMarkerLayer → IICRC S500/S520/S700 overlay markers (RA-2953)
 *   - SketchScaleModal     → 2-click scale calibration
 *   - FloorPlanUnderlayLoader → OTH floor plan fetcher
 *
 * State persistence: auto-saves to /api/inspections/[id]/sketches on change.
 */

import { useDraftIsSomeoneElses } from "@/lib/offline/use-capture-owner";
import { DraftAuthorNotice } from "@/components/offline/DraftAuthorLock";
import {
  useState,
  useRef,
  useCallback,
  useEffect,
  useId,
  useMemo,
} from "react";
import dynamic from "next/dynamic";
import { cn } from "@/lib/utils";
import {
  Loader2,
  Save,
  Check,
  FileDown,
  Ruler,
  Magnet,
  AlertTriangle,
  Download,
  RefreshCw,
  Trash2,
  X,
  CircleCheck,
} from "lucide-react";
import { apiErrorMessage } from "@/lib/api-error-message";
import {
  FINISHED_JOB_KEPT_ON_SCREEN,
  isFinishedJobResponse,
} from "@/lib/inspections/finished-job";
import {
  enqueueSketchSave,
  discardSupersededSketchSaves,
  getPendingEntries,
  getFailedEntries,
  isParkedByFinishedJob,
  retryFailedEntry,
  removeFailedEntry,
  type SyncQueueEntry,
  type SketchSavePayload,
  SKETCH_SAVE_REPLAYED_CHANNEL,
  SKETCH_SAVE_REPLAYED_EVENT,
  type SketchSaveReplayedDetail,
} from "@/lib/nir-sync-queue";
import {
  FLOOR_REVISION_HEADER,
  NEW_FLOOR_REVISION,
  isFloorRevisionConflict,
  readFloorRevision,
} from "@/lib/sketch/floor-revision";
import {
  OFFLINE_CONTEXT_EVENT,
  beginCapture,
  isSameSignIn,
  ownsOfflineEntry,
  sendAs,
  type CaptureOwner,
} from "@/lib/offline/account-boundary";
import { saveFileCopy } from "@/lib/save-file-copy";
import toast from "react-hot-toast";
import { importSketchUserMessage } from "@/lib/sketch/import-sketch-user-message";
import {
  droppedRoomsNote,
  emptyImportMessage,
  summariseReaderOutcome,
} from "@/lib/sketch/import-outcome-message";
import {
  omitRoomsAlreadyOnCanvas,
  referenceImportFailureMessage,
  requestReferenceRooms,
  type UnderlayReferenceBinding,
} from "@/lib/sketch/reference-room-import";
import {
  captureFloorsHaveDrawableContent,
  sketchDataForCaptureEditor,
} from "@/lib/sketch/capture-floor-hydration";
import {
  ImportSketchStatusBanner,
  type ImportSketchBannerProps,
} from "./ImportSketchStatusBanner";
import { prepareInspectionPhoto, uploadInspectionPhoto } from "@/lib/inspection-photo-upload";
import { useCapacitor } from "@/components/providers/CapacitorProvider";
import { startRoomPlanCapture } from "@/lib/capacitor-roomplan-bridge";
import {
  confirmRoomPlanMeasurement,
  recordRoomPlanExclude,
  recordRoomPlanLabelCorrection,
} from "@/lib/sketch/roomplan-correction";
import { commitRoomPanelEdit } from "@/lib/sketch/room-panel-commit";
import { ROOM_COLORS } from "@/lib/sketch/room-colors";
import {
  clearDetailsLostFromRoomData,
  fabricObjectToSelected,
} from "@/lib/sketch/selected-object";
import { applyRoomModifiedGeometry } from "@/lib/sketch/room-modified-geometry";
import {
  applyServerRoomProvenance,
  provenanceAfterRefusedMeasurement,
  roomMeasurementRejectionToast,
  confirmAiSuggestedMeasurement,
  roomShapeSnapshot,
  type RoomMeasurementInput,
} from "@/lib/sketch/ai-suggested-confirm";
import { shoelaceArea, PX_PER_METRE } from "@/lib/sketch/extract-rooms";
import { polygonAbsolutePoints } from "@/lib/sketch/fabric-absolute";
import {
  fabricJsonFromStoredSketchData,
  scaleConfigFromStoredSketchData,
  roomMoistureCropFromStoredSketchData,
  damageMarkersFromStoredSketchData,
} from "@/lib/sketch/pending-sketch-load";
import {
  isEmptySketchData,
  pickSketchDataForSave,
  sketchHasUnconfirmedRooms,
} from "@/lib/sketch/sketch-data-guards";
import {
  isSketchFieldComplete,
  withSketchFieldComplete,
} from "@/lib/sketch/sketch-field-status";
import {
  buildingContextFromSketchReportPrefillApi,
  initialSketchCountryFromPostcode,
  normalizePropertyYearBuilt,
  type SketchReportPrefillApiBody,
} from "@/lib/sketch/sketch-building-context";
import {
  resizeRectRoomFromDims,
  roomLengthWidthM,
  parseRoomEdgeHostWallId,
} from "@/lib/sketch/room-defaults";
import {
  formatRoomLabel,
  roomAreaM2,
  DEFAULT_PX_PER_METRE,
} from "@/lib/sketch/tool-objects";
import {
  canonicalRoomAreaFields,
  confirmRoomAreaFields,
  DIMENSIONS_AREA_SOURCE,
  GEOMETRY_AREA_SOURCE,
} from "@/lib/sketch/room-area-from-geometry";
import { withCalibrationHistory } from "@/lib/sketch/scale-calibration";
import {
  clampWallThicknessM,
  wallThicknessPx,
} from "@/lib/sketch/wall-thickness";
import { wallAbsoluteSegment } from "@/lib/sketch/fabric-absolute";

import { SketchDockToolbar } from "./SketchDockToolbar";
import { SketchFloorTabs } from "./SketchFloorTabs";
import type { SketchFloor } from "./SketchFloorTabs";
import { SketchSelectionPanel } from "./SketchSelectionPanel";
import type { SelectedObject, MaterialOption } from "./SketchSelectionPanel";
import { ANZ_MATERIAL_OPTIONS } from "@/lib/anz/material-options";
import { isDemoInspectionId } from "@/lib/inspections/demo-inspection";
import { jobHasAiRaisedAcm } from "@/lib/anz/photo-ai-whs";
import { SketchMoistureLayer } from "./SketchMoistureLayer";
import type { MoisturePin } from "./SketchMoistureLayer";
import { SketchEvidenceLayer } from "./SketchEvidenceLayer";
import { SketchDamageMarkerLayer } from "./SketchDamageMarkerLayer";
import { SketchInvestigationLayer } from "./SketchInvestigationLayer";
import { ChromeScanLine } from "@/components/brand/chrome-icons";
import { useConfirmDialog } from "@/components/ConfirmDialog";
import {
  buildInvestigationOverlay,
  type SketchViewMode,
} from "@/lib/sketch/investigation-overlay";
import {
  IDENTITY_OVERLAY_VIEWPORT,
  overlayViewportFromVpt,
  type OverlayViewport,
} from "@/lib/sketch/overlay-viewport";
import {
  parseDamageMarkers,
  type DamageMarker,
  type DamageMarkerSeverity,
  type DamageMarkerType,
} from "@/lib/sketch/damage-markers";
import {
  applyDockZoom,
  DOCK_ZOOM_MAX,
  DOCK_ZOOM_MIN,
  overlayFromDockCanvas,
  resetDockZoom,
} from "@/lib/sketch/dock-zoom";
import type {
  EvidencePinView,
  ExistingEvidencePhoto,
} from "./SketchEvidenceLayer";
import type { DamageKind } from "@/lib/sketch/damage-zone";
import {
  findContainingRoom,
  roomsFromFabricObjects,
} from "@/lib/sketch/damage-zone";
import { SketchScaleModal } from "./SketchScaleModal";
import type { ScaleConfig } from "./SketchScaleModal";
import { FloorPlanUnderlayLoader } from "./FloorPlanUnderlayLoader";
import {
  RedrawFromSourcesPanel,
  type StoredOutline,
  type UsedClientPlan,
} from "./RedrawFromSourcesPanel";
import {
  HIDDEN_REFERENCE_OPACITY,
  OUTLINE_OBJECT_ID,
  OUTLINE_PROVIDER_NAMES,
  REDRAW_LABEL_OBJECT_ID,
  addRedrawSource,
  outlineObjectData,
  outlineToCanvasPoints,
  readRedrawSources,
  redrawLabelText,
  type RedrawSource,
} from "@/lib/sketch/redraw/redraw";
import { UnderlayTransformControls } from "./UnderlayTransformControls";
import { SketchStartOverlay } from "./SketchStartOverlay";
import { SketchCreateCoach } from "./SketchCreateCoach";
import { SketchPlanLifecycleBanner } from "./SketchPlanLifecycleBanner";
import { SketchRoomMoistureCrop } from "./SketchRoomMoistureCrop";
import type { ToolMode, FabricCanvasRef } from "./SketchCanvas";
import { createRenderFreshnessTracker } from "@/lib/sketch/render-freshness";
import {
  coerceToolForMode,
  readEditorMode,
  writeEditorMode,
  type SketchEditorMode,
} from "@/lib/sketch/editor-mode";
import { roomListFromSeeds } from "@/lib/sketch/room-list-parser";
import {
  derivePlanLifecyclePhase,
  shouldDefaultToQuickEdit,
} from "@/lib/sketch/plan-lifecycle";
import {
  contentBoundsForRoomCrop,
  filterPinsInRoom,
  roomPolygonToCropRect,
  type RoomCropRect,
  type RoomMoistureCropMeta,
} from "@/lib/sketch/room-moisture-crop";
import { exportSketchPng } from "@/lib/sketch/export-sketch-png";

const SketchCanvas = dynamic(() => import("./SketchCanvas"), {
  ssr: false,
  loading: () => (
    <div className="flex items-center justify-center flex-1 text-white/40">
      <Loader2 size={20} className="animate-spin mr-2" />
      Loading canvas…
    </div>
  ),
});

// ─── Floor data ────────────────────────────────────────────
interface FloorData {
  floor: SketchFloor;
  /**
   * React key for this floor's canvas. The floor id is swapped from a local
   * temp id to the server sketch id on first save; keying the canvas on that
   * id remounts Fabric and drops the drawing in progress.
   */
  clientKey: string;
  canvasRef: React.MutableRefObject<FabricCanvasRef | null>;
  moisturePins: MoisturePin[];
  evidencePins: EvidencePinView[];
  damageMarkers: DamageMarker[];
  backgroundUrl: string | null;
  backgroundOpacity: number;
  // PR4b: underlay transform. null scale/offset = legacy fit-to-width baseline.
  backgroundScale: number | null;
  backgroundOffsetX: number | null;
  backgroundOffsetY: number | null;
  backgroundLockAspect: boolean;
  scaleConfig: ScaleConfig | null;
  /** Fabric JSON waiting for SketchCanvas onReady (reload persistence). */
  pendingSketchData?: Record<string, unknown> | null;
  /** Last non-empty toJSON — used when unmount flush runs after Fabric dispose. */
  sketchSnapshot?: Record<string, unknown> | null;
  /** Technician marked this floor's sketch field-complete (local, not carrier sync). */
  fieldComplete?: boolean;
  /** Last room moisture crop used for report-scoped export. */
  roomMoistureCrop?: RoomMoistureCropMeta | null;
}

// ─── Props ─────────────────────────────────────────────────
export interface SketchEditorV2Props {
  inspectionId?: string;
  propertyAddress?: string;
  propertyPostcode?: string;
  /**
   * Job build year — drives WHS asbestos gating in the selection panel
   * (platform audit I-3 / Phil's whs-gate: unknown year stays conservative).
   */
  propertyYearBuilt?: number | null;
  readonly?: boolean;
  /**
   * Editor mode. `"guided"` (homeowner self-capture) restricts the toolbar to
   * basic capture tools, hides technician compliance controls (materials, S500
   * water category, WHS gate, jurisdiction/NHCover) and hides export / scale /
   * underlay. Default `"technician"`.
   */
  mode?: "technician" | "guided";
  /**
   * Homeowner self-capture token. When set, the editor saves to the public
   * capture route (POST /api/capture/[token]/sketch) instead of the authed
   * inspection route, and skips the authed load/materials fetches. Pair with
   * mode="guided". (Homeowner Phase 4.)
   */
  captureToken?: string;
  className?: string;
  width?: number;
  /**
   * Logical canvas size used for PDF export / RoomPlan coordinate mapping and
   * as the ResizeObserver fallback before the host has a measured size.
   * Panel chrome height is viewport-driven (`h-[calc(100dvh-…)]`), not this value.
   */
  height?: number;
  /**
   * RA-2967 — When true and a propertyAddress is present, the floor plan
   * underlay panel attempts to fetch on mount. Driven by active
   * FLOORPLAN_UNDERLAY entitlement (not a Settings toggle).
   */
  autoFetchFloorPlan?: boolean;
  /** After a durable online save — parent can refresh sketch room lists. */
  onSketchPersisted?: () => void;
  /**
   * Bump when authoritative sketch data changed elsewhere (e.g. homeowner
   * promote). The editor reloads floors from the API when this token changes.
   */
  sketchReloadToken?: number;
  /** Deep-link: select a room on the active floor (Fabric room id). */
  focusSketchRoomId?: string | null;
  /** When true with focusSketchRoomId, open the room moisture map tool. */
  mapMoistureForRoom?: boolean;
  /**
   * `hub` — inspection tab embed with a stable min canvas height.
   * `fullscreen` — legacy viewport-tall panel (capture / dedicated routes).
   */
  embedMode?: "hub" | "fullscreen";
  /**
   * RA-8241 — floors from GET /api/capture/[token] so homeowners resume
   * quarantined work. Only used with captureToken + mode guided.
   */
  captureInitialFloors?: import("@/lib/sketch/capture-floor-hydration").CaptureHydrationFloor[];
  /**
   * Rooms already recorded on the job (affected areas). Pre-fills "Build from
   * a room list" so a technician never types a room twice.
   */
  roomSeeds?: import("@/lib/sketch/room-list-parser").RoomSeed[];
}

// ─── Helpers ───────────────────────────────────────────────

function makeFabricCanvas(): React.MutableRefObject<FabricCanvasRef | null> {
  return { current: null };
}

/**
 * Decides the save indicator after one save tick.
 * Invariant: never claim "Saved" unless a floor actually persisted online, and
 * surface an explicit failure for capture-mode saves (which have no offline
 * queue) when nothing saved — otherwise a failed homeowner save silently shows
 * "Saved" and the work is lost.
 */
export function nextSaveIndicator(input: {
  succeededOnline: number;
  captureFailedThisTick: boolean;
}): { markSaved: boolean; captureFailed: boolean } {
  return {
    markSaved: input.succeededOnline > 0,
    captureFailed: input.captureFailedThisTick && input.succeededOnline === 0,
  };
}


/** RA-8056 — one id per load of the plan in a mounted editor. */
/** A queued floor plan that still sends by itself (not one held as failed). */
const isWaitingSketch = (entry: SyncQueueEntry) =>
  entry.type === "sketch-save" && entry.status === "pending";

function newEditorSessionId(): string {
  return typeof crypto !== "undefined" &&
    typeof crypto.randomUUID === "function"
    ? crypto.randomUUID()
    : `${Date.now()}-${Math.random().toString(36).slice(2)}`;
}

export function SketchEditorV2({
  inspectionId,
  propertyAddress,
  propertyPostcode,
  propertyYearBuilt,
  readonly = false,
  mode = "technician",
  captureToken,
  className,
  width = 1200,
  height = 820,
  autoFetchFloorPlan = false,
  onSketchPersisted,
  sketchReloadToken,
  focusSketchRoomId = null,
  mapMoistureForRoom = false,
  embedMode = "fullscreen",
  captureInitialFloors,
  roomSeeds,
}: SketchEditorV2Props) {
  const hubEmbed = embedMode === "hub";
  const guided = mode === "guided";
  // Homeowner capture mode: save to the public token route; skip authed fetches.
  const captureMode = !!captureToken;
  const uid = useId();
  const { hasNativeRoomPlan } = useCapacitor();

  // Fabric used a fixed 1200×800 surface while the host filled the panel, so the
  // right half of wide viewports was dead space (strokes/clicks only on the left).
  const canvasHostRef = useRef<HTMLDivElement>(null);
  const [viewport, setViewport] = useState({ width, height });
  const [overlayVpt, setOverlayVpt] = useState<OverlayViewport>(
    IDENTITY_OVERLAY_VIEWPORT,
  );
  /** Overlay the pins are drawn with — Fit Canvas restores THIS, not a desynced Fabric matrix. */
  const overlayVptRef = useRef<OverlayViewport>(overlayVpt);
  overlayVptRef.current = overlayVpt;
  /** Live overlay from before the first dock Zoom In/Out this gesture. */
  const dockZoomBaselineRef = useRef<OverlayViewport | null>(null);
  const [fabricReady, setFabricReady] = useState(false);

  useEffect(() => {
    const el = canvasHostRef.current;
    if (!el) return;

    const applySize = () => {
      const minCanvasH = hubEmbed ? 700 : 300;
      const w = Math.max(320, Math.floor(el.clientWidth));
      const h = Math.max(minCanvasH, Math.floor(el.clientHeight));
      if (w <= 0 || h <= 0) return;
      setViewport((prev) =>
        prev.width === w && prev.height === h ? prev : { width: w, height: h },
      );
    };

    applySize();
    const ro = new ResizeObserver(applySize);
    ro.observe(el);
    return () => ro.disconnect();
  }, [hubEmbed]);

  // ── Floor state ────────────────────────────────────────
  // Stable canvas key. Not derived from floorNumber: removing a floor does
  // not renumber the rest, so those numbers can repeat. A counter also
  // matches on the server and client render of the initial floor.
  const floorClientKeySeq = useRef(0);
  const allocFloorClientKey = useCallback(() => {
    floorClientKeySeq.current += 1;
    return `ck-${floorClientKeySeq.current}`;
  }, []);
  const [floorsData, setFloorsData] = useState<FloorData[]>(() => [
    {
      floor: { id: `${uid}-f0`, floorNumber: 0, floorLabel: "Ground Floor" },
      clientKey: allocFloorClientKey(),
      canvasRef: makeFabricCanvas(),
      moisturePins: [],
      evidencePins: [],
      damageMarkers: [],
      backgroundUrl: null,
      backgroundOpacity: 0.35,
      backgroundScale: null,
      backgroundOffsetX: null,
      backgroundOffsetY: null,
      backgroundLockAspect: true,
      scaleConfig: null,
    },
  ]);
  const [activeIdx, setActiveIdx] = useState(0);

  // ── UI state ───────────────────────────────────────────
  const [toolMode, setToolMode] = useState<ToolMode>("select");
  const [editorMode, setEditorMode] = useState<SketchEditorMode>("advanced");
  const editorModeUserSetRef = useRef(false);
  const [damageKind, setDamageKind] = useState<DamageKind>("water");
  const [markerType, setMarkerType] =
    useState<DamageMarkerType>("water_cat1");
  const [markerSeverity, setMarkerSeverity] =
    useState<DamageMarkerSeverity>("moderate");
  const [equipmentKind, setEquipmentKind] =
    useState<import("@/lib/sketch/equipment-symbols").EquipmentKind>(
      "dehumidifier",
    );
  const [roomTemplateKind, setRoomTemplateKind] =
    useState<import("@/lib/sketch/room-defaults").RoomTemplateKind>("rect");
  const [roomTemplateRotateQuarters, setRoomTemplateRotateQuarters] =
    useState(0);
  const [roomTemplateFlipH, setRoomTemplateFlipH] = useState(false);
  const [roomTemplateFlipV, setRoomTemplateFlipV] = useState(false);
  const [evidenceUploading, setEvidenceUploading] = useState(false);
  const [pendingPinPhoto, setPendingPinPhoto] = useState<{
    coords: { x: number; y: number; nx: number; ny: number };
    floorIndex: number;
    floorId: string;
    floorClientKey: string;
    inspectionId: string;
    /** Who placed it; Retry never sends it as anyone else (RA-7968). */
    capturedBy: CaptureOwner;
    file: File;
    preparedFile?: File;
    key: string;
    verifiedPhoto?: ExistingEvidencePhoto;
    error?: string;
  } | null>(null);
  const [pendingExistingPin, setPendingExistingPin] = useState<{
    key: string;
    coords: { x: number; y: number; nx: number; ny: number };
    floorIndex: number;
    floorId: string;
    floorClientKey: string;
    inspectionId: string;
    capturedBy: CaptureOwner;
    photo: ExistingEvidencePhoto;
    error?: string;
  } | null>(null);
  const pinIsSomeoneElses = useDraftIsSomeoneElses(
    () => (pendingPinPhoto ?? pendingExistingPin)?.capturedBy ?? null,
  );
  // Keep unresolved page-local pin requests with their original job during
  // an in-place inspection switch. The normal dashboard remounts per job;
  // this also protects callers that reuse this editor instance.
  const pendingByInspectionRef = useRef(new Map<string, {
    photo: typeof pendingPinPhoto;
    existing: typeof pendingExistingPin;
  }>());
  const pendingInspectionRef = useRef(inspectionId);
  const pendingPinPhotoRef = useRef(pendingPinPhoto);
  pendingPinPhotoRef.current = pendingPinPhoto;
  const pendingExistingPinRef = useRef(pendingExistingPin);
  pendingExistingPinRef.current = pendingExistingPin;
  const recordPersistedPendingFloor = useCallback((jobId: string, clientKey: string, localId: string, persistedId: string) => {
    const update = <T extends { inspectionId: string; floorClientKey: string; floorId: string }>(pending: T | null): T | null =>
      pending?.inspectionId === jobId && pending.floorClientKey === clientKey && pending.floorId === localId
        ? { ...pending, floorId: persistedId }
        : pending;
    pendingPinPhotoRef.current = update(pendingPinPhotoRef.current);
    pendingExistingPinRef.current = update(pendingExistingPinRef.current);
    setPendingPinPhoto(update);
    setPendingExistingPin(update);
    const parked = pendingByInspectionRef.current.get(jobId);
    if (parked) pendingByInspectionRef.current.set(jobId, {
      photo: update(parked.photo), existing: update(parked.existing),
    });
  }, []);
  useEffect(() => {
    const previousId = pendingInspectionRef.current;
    if (previousId === inspectionId) return;
    if (previousId) {
      const previous = { photo: pendingPinPhotoRef.current, existing: pendingExistingPinRef.current };
      if (previous.photo || previous.existing) pendingByInspectionRef.current.set(previousId, previous);
      else pendingByInspectionRef.current.delete(previousId);
    }
    pendingInspectionRef.current = inspectionId;
    const restored = inspectionId ? pendingByInspectionRef.current.get(inspectionId) : undefined;
    setPendingPinPhoto(restored?.photo ?? null);
    setPendingExistingPin(restored?.existing ?? null);
  }, [inspectionId]);
  const [existingEvidencePhotos, setExistingEvidencePhotos] = useState<
    ExistingEvidencePhoto[]
  >([]);
  /** Dismiss empty-canvas start chooser after the tech picks a path. */
  const [startOverlayDismissed, setStartOverlayDismissed] = useState(false);
  const [createCoachDismissed, setCreateCoachDismissed] = useState(false);

  // Re-open the studio when the technician moves to a blank floor
  // (Add floor, or switch away from a drawn floor). Dismissal is per-visit.
  useEffect(() => {
    const fd = floorsData[activeIdx];
    if (!fd) return;
    const blank =
      !fd.backgroundUrl &&
      fd.moisturePins.length === 0 &&
      fd.evidencePins.length === 0 &&
      fd.damageMarkers.length === 0 &&
      isEmptySketchData(fd.sketchSnapshot ?? fd.pendingSketchData);
    if (blank) {
      setStartOverlayDismissed(false);
      setCreateCoachDismissed(false);
    }
    // Only when the active floor changes — not on every sketch keystroke.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [activeIdx]);
  const [planReadyAck, setPlanReadyAck] = useState(false);
  /** Separate from confirm ack — keeps “Plan ready” visible until Got it / Advanced. */
  const [planReadyBannerDismissed, setPlanReadyBannerDismissed] =
    useState(false);
  const [scanInFlight, setScanInFlight] = useState(false);
  const [roomMoistureSession, setRoomMoistureSession] = useState<{
    roomId: string;
    points: Array<{ x: number; y: number }>;
    crop: RoomCropRect;
    label?: string;
  } | null>(null);
  const underlayPanelRef = useRef<HTMLDivElement>(null);
  const underlayOpenUploadRef = useRef<(() => void) | null>(null);
  // RA-6844 [A5]: grid + right-angle snap for the draw tools. On by default so
  // walls square up and land on the grid; toggled off for freeform tracing.
  const [snapEnabled, setSnapEnabled] = useState(true);
  // RA-8372: read-only source / pathway / receptor view over the plan.
  const [viewMode, setViewMode] = useState<SketchViewMode>("plan");
  const [selectedObj, setSelectedObj] = useState<SelectedObject | null>(null);
  const selectedObjRef = useRef<SelectedObject | null>(null);
  selectedObjRef.current = selectedObj;

  // Seed with the offline-bundled ANZ materials so the picker + WHS gate work
  // with no connectivity (spec §4.1); the API replaces this when reachable.
  const [materials, setMaterials] =
    useState<MaterialOption[]>(ANZ_MATERIAL_OPTIONS);
  const [country, setCountry] = useState<"AU" | "NZ">(() =>
    initialSketchCountryFromPostcode(propertyPostcode),
  );
  const propertyYearFromProps = useMemo(
    () => normalizePropertyYearBuilt(propertyYearBuilt),
    [propertyYearBuilt],
  );
  const [prefilledPropertyYear, setPrefilledPropertyYear] = useState<
    number | undefined
  >();
  const effectivePropertyYearBuilt =
    propertyYearFromProps ?? prefilledPropertyYear;
  const [showScaleModal, setShowScaleModal] = useState(false);
  const [saving, setSaving] = useState(false);
  const [savedAt, setSavedAt] = useState<Date | null>(null);
  // RA-8236: the reference applied in this session, bound to its exact floor.
  const [underlayReference, setUnderlayReference] =
    useState<UnderlayReferenceBinding | null>(null);
  // Capture mode (homeowner self-capture) has no offline queue, so a failed
  // save must surface as an explicit error rather than a false "Saved".
  const [captureSaveFailed, setCaptureSaveFailed] = useState(false);
  const [importSketchBanner, setImportSketchBanner] =
    useState<ImportSketchBannerProps | null>(null);
  // RA-1762 — running count of sketch saves currently held in the
  // offline queue (this tab's enqueues only; cross-tab counts come
  // from useNirOffline if the parent provider exposes them). Surfaced
  // in the existing save-status indicator alongside saving / savedAt
  // so the user has feedback that work is buffered, not lost.
  const [offlinePending, setOfflinePending] = useState(0);
  // RA-1769 — entries whose retry budget was exhausted. Surfaced in a
  // separate (red) state in the indicator; clicking opens a recovery
  // panel where the user can retry, export, or discard.
  const [failedEntries, setFailedEntries] = useState<SyncQueueEntry[]>([]);
  const [failedPanelOpen, setFailedPanelOpen] = useState(false);
  const [exportingPdf, setExportingPdf] = useState(false);
  const [historyState, setHistoryState] = useState({
    canUndo: false,
    canRedo: false,
  });
  // Don't mount Fabric until GET /sketches finishes — avoids an empty canvas
  // winning the race against restore on full page refresh.
  const [sketchesHydrated, setSketchesHydrated] = useState(
    () => (captureMode ? false : !inspectionId),
  );

  useEffect(() => {
    setPrefilledPropertyYear(undefined);
  }, [inspectionId]);

  useEffect(() => {
    if (captureToken || !inspectionId || propertyYearFromProps != null) return;
    let cancelled = false;
    (async () => {
      try {
        const res = await fetch(
          `/api/inspections/${encodeURIComponent(inspectionId)}/report-prefill`,
        );
        if (!res.ok || cancelled) return;
        const data = (await res.json()) as SketchReportPrefillApiBody;
        const ctx = buildingContextFromSketchReportPrefillApi(data);
        if (cancelled) return;
        if (ctx.propertyYearBuilt != null) {
          setPrefilledPropertyYear(ctx.propertyYearBuilt);
        }
      } catch {
        // Prefill is best-effort; unknown year keeps the WHS gate conservative.
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [captureToken, inspectionId, propertyYearFromProps]);
  const [loadedInspectionId, setLoadedInspectionId] = useState<string | null>(null);
  const [sketchLoadError, setSketchLoadError] = useState(false);
  const [sketchLoadAttempt, setSketchLoadAttempt] = useState(0);
  const sketchReloadTokenSeen = useRef<number | undefined>(undefined);

  const saveTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  // RA-8197: the session a pending debounced save was scheduled under, and a
  // handle on performSave for the load effect (declared above performSave).
  const pendingSaveSessionRef = useRef<string | null>(null);
  // RA-8197 item 1: revisions that a replay of one of this editor's own
  // queued saves produced, by `${editorSessionId}:${floorNumber}`, and the
  // saves waiting to hear of one. A live save refused because its own older
  // queued save replayed first may adopt exactly such a revision and retry.
  const ownReplayRevisionsRef = useRef(new Map<string, Set<string>>());
  const ownReplayWaitersRef = useRef(new Set<() => void>());
  const performSaveRef = useRef<
    | ((
        renderImage?: boolean,
        sessionId?: string,
        capturedBy?: CaptureOwner,
      ) => Promise<void>)
    | null
  >(null);
  // RA-8056: the revision of each floor (by clientKey) this editor loaded or
  // last saved. Sent with every save so the route refuses one based on an
  // older floor (another tab or device saved since) instead of letting its
  // room snapshot delete or detach the newer rooms. No entry = a floor this
  // editor created (`none`); `null` = loaded without a revision (send none).
  const floorRevisionRef = useRef(new Map<string, string | null>());
  // One id per mounted editor; the offline queue coalesces only its own saves.
  // It is renewed on every load of the plan (see the load effect).
  const editorSessionIdRef = useRef("");
  if (!editorSessionIdRef.current) {
    editorSessionIdRef.current = newEditorSessionId();
  }
  // RA-8056: floors (by clientKey) whose save was refused as a revision
  // conflict. Saving pauses on them until the plan is reloaded.
  const revisionConflictRef = useRef(new Set<string>());
  const [revisionConflictLabels, setRevisionConflictLabels] = useState<
    string[]
  >([]);
  // RA-8197: the same floors as revisionConflictRef, as state, so a paused
  // floor renders read-only. An edit on it could be neither saved nor queued.
  const [revisionConflictKeys, setRevisionConflictKeys] = useState<string[]>(
    [],
  );
  // False when a refused edit could not be stored on the device; the notice
  // then says it exists only on this screen.
  const [revisionConflictKept, setRevisionConflictKept] = useState(true);
  // RA-7968: floors (by clientKey) refused because the job is finished. Their
  // edits update one copy on this device instead of being sent.
  // The value is the `clientUpdatedAt` of the copy kept last.
  const finishedJobFloorsRef = useRef(new Map<string, number>());
  // RA-7968: who made the latest edit, fixed when it was made. A save that ends
  // after someone else signs in is filed under this person, never the next one.
  const editedByRef = useRef<CaptureOwner | null>(null);
  const [finishedJobNotice, setFinishedJobNotice] = useState<{
    message: string;
    kept: boolean;
  } | null>(null);
  const confirmedFabricObjectIdsRef = useRef<Set<string>>(new Set());
  /**
   * RA-8233 — on-site measurements entered at Confirm for AI-suggested
   * rooms, sent with the next save of the room's floor. Cleared once the
   * server answers for them, so a later geometry edit is never re-bound to
   * an old measurement.
   */
  const pendingRoomMeasurementsRef = useRef<Map<string, RoomMeasurementInput>>(
    new Map(),
  );
  /** RA-8233 — room shape when each pending measurement was entered. */
  const pendingMeasurementShapeRef = useRef<Map<string, string>>(new Map());
  /** RA-7091 — run pending RoomPlan custody recovery once per inspection. */
  const roomPlanRecoveryKeyRef = useRef<string | null>(null);

  // ── Load sketch data from API ──────────────────────────
  useEffect(() => {
    // RA-7542 — job change must not keep the previous job's selection chrome.
    setSelectedObj(null);
    if (captureMode) return;
    if (!inspectionId) {
      setSketchesHydrated(true);
      return;
    }
    let cancelled = false;
    setSketchesHydrated(false);
    setSketchLoadError(false);
    revisionConflictRef.current = new Set();
    setRevisionConflictLabels([]);
    setRevisionConflictKeys([]);
    setRevisionConflictKept(true);
    finishedJobFloorsRef.current = new Map();
    setFinishedJobNotice(null);
    // RA-8197: an edit made just before this load scheduled a save that has
    // not fired. Run it now, under the session it was made in, so it can
    // never carry this canvas under the new session and be dropped as
    // superseded by the reloaded canvas's first save. The load waits for it,
    // so the save reads this canvas before the stored plan replaces it.
    let pendingFlush: Promise<void> | undefined;
    if (saveTimerRef.current) {
      clearTimeout(saveTimerRef.current);
      saveTimerRef.current = null;
      const pendingSession =
        pendingSaveSessionRef.current ?? editorSessionIdRef.current;
      pendingSaveSessionRef.current = null;
      // Read every canvas now: this load unmounts them before the save runs,
      // and the save then falls back to each floor's snapshot.
      for (const fd of floorsDataRef.current) {
        try {
          const json = fd.canvasRef.current?.toJSON() as
            | Record<string, unknown>
            | undefined;
          if (json && !isEmptySketchData(json)) fd.sketchSnapshot = json;
        } catch {
          // A disposed canvas keeps its last snapshot.
        }
      }
      pendingFlush = performSaveRef.current?.(false, pendingSession);
    }
    // RA-8056: each load is a new editor session. The canvas is replaced by
    // the stored plan, so saves queued before it are not part of what this
    // editor saves next and must not be dropped as superseded by it.
    editorSessionIdRef.current = newEditorSessionId();
    (async () => {
      try {
        await pendingFlush?.catch(() => undefined);
        if (cancelled) return;
        const res = await fetch(`/api/inspections/${inspectionId}/sketches`);
        if (!res.ok) throw new Error(`Floor plan read failed (${res.status})`);
        const { sketches } = (await res.json()) as {
          sketches: Array<{
            id: string;
            floorNumber: number;
            floorLabel: string;
            sketchData: Record<string, unknown> | null;
            backgroundImageUrl?: string | null;
            backgroundImageOpacity?: number | null;
            backgroundImageScale?: number | null;
            backgroundImageOffsetX?: number | null;
            backgroundImageOffsetY?: number | null;
            moisturePoints?: unknown[] | null;
            country?: "AU" | "NZ" | null;
            revision?: string;
          }>;
        };
        if (!Array.isArray(sketches)) throw new Error("Floor plan response is invalid");
        if (cancelled) return;

        if (sketches?.length) {
          setCountry(sketches.some((s) => s.country === "NZ") ? "NZ" : "AU");

          const loaded: FloorData[] = sketches.map((s, i) => {
            const canvasRef = makeFabricCanvas();
            const pendingSketchData = fabricJsonFromStoredSketchData(
              s.sketchData,
            );
            return {
              floor: {
                id: s.id ?? `${uid}-f${i}`,
                floorNumber: s.floorNumber,
                floorLabel: s.floorLabel,
              },
              clientKey: s.id,
              canvasRef,
              moisturePins: (s.moisturePoints as MoisturePin[] | null) ?? [],
              evidencePins: [],
              damageMarkers: parseDamageMarkers(
                damageMarkersFromStoredSketchData(s.sketchData),
              ),
              backgroundUrl: s.backgroundImageUrl ?? null,
              backgroundOpacity:
                typeof s.backgroundImageOpacity === "number"
                  ? s.backgroundImageOpacity
                  : 0.35,
              backgroundScale:
                typeof s.backgroundImageScale === "number"
                  ? s.backgroundImageScale
                  : null,
              backgroundOffsetX:
                typeof s.backgroundImageOffsetX === "number"
                  ? s.backgroundImageOffsetX
                  : null,
              backgroundOffsetY:
                typeof s.backgroundImageOffsetY === "number"
                  ? s.backgroundImageOffsetY
                  : null,
              backgroundLockAspect: true,
              scaleConfig:
                (scaleConfigFromStoredSketchData(
                  s.sketchData,
                ) as ScaleConfig | null) ?? null,
              pendingSketchData,
              sketchSnapshot: pendingSketchData,
              fieldComplete: isSketchFieldComplete(s.sketchData),
              roomMoistureCrop: roomMoistureCropFromStoredSketchData(
                s.sketchData,
              ),
            };
          });

          floorRevisionRef.current = new Map(
            sketches.map((s) => [s.id, readFloorRevision(s)]),
          );
          setFloorsData(loaded);
          // Existing geometry → skip the empty-canvas start chooser.
          if (
            loaded.some(
              (fd) =>
                !isEmptySketchData(fd.pendingSketchData) ||
                fd.backgroundUrl ||
                fd.moisturePins.length > 0 ||
                fd.damageMarkers.length > 0,
            )
          ) {
            setStartOverlayDismissed(true);
            setPlanReadyBannerDismissed(true);
            setPlanReadyAck(true);
          }

          // RoomGraph evidence pins (P0) — load per floor after sketch ids known
          await Promise.all(
            sketches.map(async (s, i) => {
              if (!s.id) return;
              try {
                const er = await fetch(
                  `/api/inspections/${inspectionId}/sketches/${s.id}/evidence-pins`,
                );
                if (!er.ok) return;
                const ej = (await er.json()) as { pins?: EvidencePinView[] };
                if (cancelled) return;
                setFloorsData((prev) =>
                  prev.map((fd, idx) =>
                    idx === i ? { ...fd, evidencePins: ej.pins ?? [] } : fd,
                  ),
                );
              } catch {
                /* non-fatal */
              }
            }),
          );
          if (cancelled) return;
        } else {
          // A successful empty response is a genuinely new plan. In a mounted
          // job switch, never retain the previous job's floor in this editor.
          floorRevisionRef.current = new Map();
          setFloorsData([{
            floor: { id: `${uid}-f0`, floorNumber: 0, floorLabel: "Ground Floor" },
            clientKey: allocFloorClientKey(), canvasRef: makeFabricCanvas(),
            moisturePins: [], evidencePins: [], damageMarkers: [],
            backgroundUrl: null, backgroundOpacity: 0.35,
            backgroundScale: null, backgroundOffsetX: null, backgroundOffsetY: null,
            backgroundLockAspect: true, scaleConfig: null,
          }]);
          setStartOverlayDismissed(false);
          setPlanReadyAck(false);
        }
        if (cancelled) return;
        setActiveIdx(0);
        setLoadedInspectionId(inspectionId);
        setSketchesHydrated(true);
      } catch {
        // A failed or malformed read is not an empty plan. Keep Fabric and
        // save controls unmounted until a successful owner-scoped reload.
        if (!cancelled) setSketchLoadError(true);
      }
    })();
    return () => {
      cancelled = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [inspectionId, sketchLoadAttempt]);

  // RA-8241 — resume homeowner session from token GET payload.
  useEffect(() => {
    if (!captureMode) return;
    if (!captureInitialFloors?.length) {
      setSketchesHydrated(true);
      return;
    }
    let cancelled = false;
    setSketchesHydrated(false);

    const loaded: FloorData[] = captureInitialFloors.map((s, _i) => {
      const canvasRef = makeFabricCanvas();
      const stored = sketchDataForCaptureEditor(s);
      const pendingSketchData = fabricJsonFromStoredSketchData(stored);
      return {
        floor: {
          id: `${uid}-cf${s.floorNumber}`,
          floorNumber: s.floorNumber,
          floorLabel: s.floorLabel,
        },
        clientKey: `capture-${s.floorNumber}`,
        canvasRef,
        moisturePins: [],
        evidencePins: [],
        damageMarkers: parseDamageMarkers(
          damageMarkersFromStoredSketchData(stored),
        ),
        backgroundUrl: null,
        backgroundOpacity: 0.35,
        backgroundScale: null,
        backgroundOffsetX: null,
        backgroundOffsetY: null,
        backgroundLockAspect: true,
        scaleConfig:
          (scaleConfigFromStoredSketchData(
            stored,
          ) as ScaleConfig | null) ?? null,
        pendingSketchData,
        sketchSnapshot: pendingSketchData,
        fieldComplete: isSketchFieldComplete(stored),
        roomMoistureCrop: roomMoistureCropFromStoredSketchData(stored),
      };
    });

    if (cancelled) return;
    setFloorsData(loaded.length ? loaded : floorsData);
    setActiveIdx(0);
    if (captureFloorsHaveDrawableContent(captureInitialFloors)) {
      setStartOverlayDismissed(true);
      setPlanReadyBannerDismissed(true);
      setPlanReadyAck(true);
    }
    setSketchesHydrated(true);
    return () => {
      cancelled = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [captureMode, captureInitialFloors, uid]);

  useEffect(() => {
    if (sketchReloadToken === undefined) return;
    if (sketchReloadTokenSeen.current === sketchReloadToken) return;
    sketchReloadTokenSeen.current = sketchReloadToken;
    if (sketchReloadToken < 1) return;
    setSketchLoadAttempt((attempt) => attempt + 1);
  }, [sketchReloadToken]);

  useEffect(() => {
    if (!inspectionId || captureMode) {
      setExistingEvidencePhotos([]);
      return;
    }
    // A job switch can finish sketch hydration before its photo request.
    // Never offer the previous job's thumbnails on the new floor in between.
    setExistingEvidencePhotos([]);
    let cancelled = false;
    fetch(`/api/inspections/${inspectionId}/photos`)
      .then((response) =>
        response.ok ? response.json() : Promise.resolve({ photos: [] }),
      )
      .then((data: { photos?: ExistingEvidencePhoto[] }) => {
        if (!cancelled) setExistingEvidencePhotos(data.photos ?? []);
      })
      .catch(() => {
        if (!cancelled) setExistingEvidencePhotos([]);
      });
    return () => {
      cancelled = true;
    };
  }, [captureMode, inspectionId]);

  // ── Load ANZ materials library for the picker (spec §5.1) ──
  useEffect(() => {
    if (captureMode) return; // guided homeowner mode uses the bundled ANZ fallback
    let cancelled = false;
    fetch("/api/materials")
      .then((r) => (r.ok ? r.json() : { materials: [] }))
      .then((d) => {
        // Only override the bundled fallback when the API actually returns data.
        if (
          !cancelled &&
          Array.isArray(d.materials) &&
          d.materials.length > 0
        ) {
          setMaterials(d.materials);
        }
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [captureMode]);

  const activeFloor = floorsData[activeIdx];
  // RA-8197: the active floor's saving is paused by a revision conflict.
  const activeFloorPaused = Boolean(
    activeFloor && revisionConflictKeys.includes(activeFloor.clientKey),
  );
  // Always-current floors for debounced saves (avoids stale fieldComplete / pins).
  const floorsDataRef = useRef(floorsData);
  floorsDataRef.current = floorsData;

  useEffect(() => {
    dockZoomBaselineRef.current = null;
    const fc = floorsDataRef.current[activeIdx]?.canvasRef.current?.getFabricCanvas() as
      | { viewportTransform?: ArrayLike<number> | null }
      | null
      | undefined;
    setOverlayVpt(overlayViewportFromVpt(fc?.viewportTransform));
  }, [activeIdx]);
  const activeIdxRef = useRef(activeIdx);
  activeIdxRef.current = activeIdx;
  const inspectionIdRef = useRef(inspectionId);
  inspectionIdRef.current = inspectionId;

  useEffect(() => {
    if (!inspectionId || pendingInspectionRef.current !== inspectionId ||
        loadedInspectionId !== inspectionId || !sketchesHydrated) return;
    // Rebind only to a server floor whose id was recorded when this pending
    // pin's original local floor save succeeded. Reused local uid-fN names do
    // not prove floor identity after a job switch.
    const rebindingFloor = (pending: { inspectionId: string; floorIndex: number; floorId: string; floorClientKey: string } | null) => {
      if (!pending || pending.inspectionId !== inspectionId || pending.floorId.startsWith(uid)) return null;
      const floor = floorsData[pending.floorIndex];
      return floor?.floor.id === pending.floorId && floor.clientKey !== pending.floorClientKey
        ? floor : null;
    };
    const photoFloor = rebindingFloor(pendingPinPhoto);
    if (photoFloor && pendingPinPhoto) setPendingPinPhoto((current) => current?.key === pendingPinPhoto.key
      ? { ...current, floorClientKey: photoFloor.clientKey } : current);
    const existingFloor = rebindingFloor(pendingExistingPin);
    if (existingFloor && pendingExistingPin) setPendingExistingPin((current) => current?.key === pendingExistingPin.key
      ? { ...current, floorClientKey: existingFloor.clientKey } : current);
    const localFloorWasRecreated = (pending: { inspectionId: string; floorIndex: number; floorId: string; floorClientKey: string } | null) =>
      pending?.inspectionId === inspectionId && pending.floorId.startsWith(uid) &&
      floorsData[pending.floorIndex]?.clientKey !== pending.floorClientKey;
    if (pendingPinPhoto && localFloorWasRecreated(pendingPinPhoto)) {
      const message = "The original unsaved floor is no longer loaded. Save the original photo and check the job photo list. Clear this pending selection, then choose the correct floor and pin location again.";
      if (pendingPinPhoto.error !== message) setPendingPinPhoto((current) => current?.key === pendingPinPhoto.key ? { ...current, error: message } : current);
    }
    if (pendingExistingPin && localFloorWasRecreated(pendingExistingPin)) {
      const message = "The original unsaved floor is no longer loaded. The photo remains on this job. Clear this pending selection, then choose the correct floor and pin location again.";
      if (pendingExistingPin.error !== message) setPendingExistingPin((current) => current?.key === pendingExistingPin.key ? { ...current, error: message } : current);
    }
  }, [floorsData, inspectionId, loadedInspectionId, pendingExistingPin, pendingPinPhoto, sketchesHydrated, uid]);

  // Hydrate Quick/Advanced preference after mount (localStorage).
  useEffect(() => {
    const stored = readEditorMode();
    setEditorMode(stored);
    setToolMode((t) => coerceToolForMode(t, stored));
  }, []);

  const planSketchData =
    activeFloor?.sketchSnapshot ?? activeFloor?.pendingSketchData ?? null;
  const hasPlanGeometry = !isEmptySketchData(planSketchData);
  const hasUnderlayOnly = Boolean(
    activeFloor?.backgroundUrl && !hasPlanGeometry,
  );
  const hasUnconfirmedRooms = sketchHasUnconfirmedRooms(planSketchData);

  const planPhase = useMemo(
    () =>
      derivePlanLifecyclePhase({
        startDismissed: startOverlayDismissed,
        scanning: scanInFlight,
        hasPlanGeometry,
        hasUnderlayOnly,
        hasUnconfirmedRooms,
        planReadyAck,
      }),
    [
      startOverlayDismissed,
      scanInFlight,
      hasPlanGeometry,
      hasUnderlayOnly,
      hasUnconfirmedRooms,
      planReadyAck,
    ],
  );

  // When a plan arrives for confirm/annotate, land in Quick edit unless the
  // tech already chose a mode this session (avoids dumping Advanced dock).
  useEffect(() => {
    if (editorModeUserSetRef.current) return;
    if (!shouldDefaultToQuickEdit(planPhase)) return;
    setEditorMode("quick");
    writeEditorMode("quick");
    setToolMode((t) => coerceToolForMode(t, "quick"));
  }, [planPhase]);

  const handleEditorModeChange = useCallback((mode: SketchEditorMode) => {
    editorModeUserSetRef.current = true;
    setEditorMode(mode);
    writeEditorMode(mode);
    setToolMode((t) => coerceToolForMode(t, mode));
  }, []);

  const selectRoomOnCanvas = useCallback(
    (roomId: string): boolean => {
      const fc = activeFloor?.canvasRef.current?.getFabricCanvas() as {
        getObjects?: () => unknown[];
        setActiveObject?: (o: unknown) => void;
        renderAll?: () => void;
      } | null;
      const objects = fc?.getObjects?.() ?? [];
      const obj = objects.find((o) => {
        const d = (o as { data?: { id?: string; type?: string } }).data;
        return d?.id === roomId && d?.type === "room";
      }) as { data?: Record<string, unknown> } | undefined;
      if (!obj) return false;
      fc?.setActiveObject?.(obj);
      fc?.renderAll?.();
      const sel = fabricObjectToSelected(
        obj,
        activeFloor?.scaleConfig?.pxPerMetre ?? DEFAULT_PX_PER_METRE,
      );
      if (sel) setSelectedObj(sel);
      return true;
    },
    [activeFloor?.canvasRef, activeFloor?.scaleConfig?.pxPerMetre],
  );

  const focusFirstUnconfirmedRoom = useCallback(() => {
    const fc = activeFloor?.canvasRef.current?.getFabricCanvas() as {
      getObjects?: () => unknown[];
    } | null;
    const objects = fc?.getObjects?.() ?? [];
    for (const o of objects) {
      const data = (o as { data?: Record<string, unknown> }).data;
      if (!data || data.type !== "room") continue;
      if (
        data.provenance === "underlay_reference" ||
        data.provenance === "ai_suggested"
      ) {
        const id = data.id as string;
        if (selectRoomOnCanvas(id)) {
          toast(
            "Confirm this room’s measurements in the panel, then repeat for each scanned room.",
            { duration: 6000 },
          );
        }
        return;
      }
    }
    toast("No rooms waiting for confirm — you can add moisture pins.");
  }, [activeFloor?.canvasRef, selectRoomOnCanvas]);

  const handleMapRoomMoisture = useCallback(
    (roomId: string) => {
      const fc = activeFloor?.canvasRef.current?.getFabricCanvas() as {
        getObjects?: () => unknown[];
      } | null;
      const objects = fc?.getObjects?.() ?? [];
      const rooms = roomsFromFabricObjects(objects);
      const room = rooms.find((r) => r.id === roomId);
      if (!room) {
        toast.error("Select a room on the plan first");
        return;
      }
      const crop = roomPolygonToCropRect(room);
      if (!crop) {
        toast.error("Room geometry is incomplete for a moisture map");
        return;
      }
      const meta = {
        roomId: room.id,
        crop,
        roomPoints: room.points.map((p) => ({ x: p.x, y: p.y })),
        canvasWidth: viewport.width,
        canvasHeight: viewport.height,
      };
      setRoomMoistureSession({
        roomId: room.id,
        points: room.points.map((p) => ({ x: p.x, y: p.y })),
        crop,
        label: room.label,
      });
      setFloorsData((prev) =>
        prev.map((fd, i) =>
          i === activeIdx ? { ...fd, roomMoistureCrop: meta } : fd,
        ),
      );
      editorModeUserSetRef.current = true;
      setEditorMode("advanced");
      writeEditorMode("advanced");
      setToolMode("moisture");
      setDamageKind("water");
      setStartOverlayDismissed(true);
      toast(
        "Drop moisture pins inside the room — freehand water stays clipped",
        {
          duration: 4000,
        },
      );
    },
    [activeFloor, activeIdx, viewport.width, viewport.height],
  );

  const focusRoomHandledRef = useRef<string | null>(null);
  useEffect(() => {
    if (!focusSketchRoomId || !sketchesHydrated) return;
    const key = `${inspectionId}:${focusSketchRoomId}:${mapMoistureForRoom}`;
    if (focusRoomHandledRef.current === key) return;
    focusRoomHandledRef.current = key;
    if (mapMoistureForRoom) {
      handleMapRoomMoisture(focusSketchRoomId);
    } else if (selectRoomOnCanvas(focusSketchRoomId)) {
      toast("Selected room on plan — confirm size, then add moisture.", {
        duration: 4000,
      });
    }
  }, [
    focusSketchRoomId,
    mapMoistureForRoom,
    sketchesHydrated,
    inspectionId,
    handleMapRoomMoisture,
    selectRoomOnCanvas,
  ]);

  const handleExitRoomMoisture = useCallback(() => {
    setRoomMoistureSession(null);
    setToolMode("select");
  }, []);

  const handleExportRoomMoisturePng = useCallback(() => {
    const crop =
      roomMoistureSession?.crop ?? activeFloor?.roomMoistureCrop?.crop;
    if (!crop || !activeFloor) {
      toast.error("Start a room moisture map first");
      return;
    }
    const canvas = activeFloor.canvasRef.current?.getFabricCanvas() as
      | Parameters<typeof exportSketchPng>[0]
      | null
      | undefined;
    if (!canvas) {
      toast.error("Canvas not ready");
      return;
    }
    try {
      const dataUrl = exportSketchPng(canvas, {
        cropBounds: contentBoundsForRoomCrop(crop),
      });
      const a = document.createElement("a");
      a.href = dataUrl;
      a.download = `room-moisture-${crop.roomId}.png`;
      a.click();
      const roomPoints =
        roomMoistureSession?.points ??
        roomsFromFabricObjects(
          (canvas as { getObjects?: () => unknown[] }).getObjects?.() ?? [],
        ).find((r) => r.id === crop.roomId)?.points ??
        [];
      const inRoom = filterPinsInRoom(activeFloor.moisturePins, roomPoints);
      toast.success(
        inRoom.length
          ? `Exported room crop (${inRoom.length} moisture pin${inRoom.length === 1 ? "" : "s"} in room)`
          : "Exported room crop PNG",
      );
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Export failed");
    }
  }, [activeFloor, roomMoistureSession]);

  // Hidden floors skip layout; re-sync Fabric hit-testing after show/resize.
  useEffect(() => {
    const fc = activeFloor?.canvasRef.current?.getFabricCanvas() as {
      calcOffset?: () => void;
    } | null;
    fc?.calcOffset?.();
  }, [activeIdx, activeFloor, viewport.width, viewport.height]);

  // ── Auto-save ───────────────────────────────────────────
  // RA-1762 — replaces the original empty `catch {}` that silently
  // dropped offline saves. Each floor save is now independent
  // (Promise.allSettled), and any per-floor failure (network, 5xx,
  // auth blip) routes the payload to the offline queue. The queue
  // drains on reconnect via lib/nir-sync-queue.ts. Coalescing in
  // enqueueSketchSave guarantees we keep only the latest state per
  // (inspectionId, floorNumber); clientUpdatedAt rides as a header
  // on each POST so the server can drop stale replays via 409.
  // ── Core save (awaitable). scheduleSave() debounces it; flushSaveNow() runs
  // it immediately and resolves after server acknowledgment — call flushSaveNow
  // before a floor switch, PDF export, or scope generation so no edits are lost
  // (RA-6762: the old `await scheduleSave()` returned void and never waited).
  // RA-7656: floors (by clientKey) whose rooms the user removed on purpose -
  // Clear Canvas, or deleting a room. The route keeps the stored rooms when a
  // save arrives without any, because a disposed or partly loaded canvas
  // posts exactly that; `userRemovedRooms` tells it this one is deliberate.
  // The value is a counter so a save only clears the mark it carried, and
  // every save keeps the mark until one is acknowledged online (queued saves
  // coalesce per floor, so the newest queued save must carry it too).
  const userRemovedRoomsRef = useRef(new Map<string, number>());
  const markUserRemovedRooms = useCallback((clientKey: string) => {
    const marks = userRemovedRoomsRef.current;
    marks.set(clientKey, (marks.get(clientKey) ?? 0) + 1);
  }, []);

  /**
   * RA-8197 item 1: resolves true once a replay of this session's own queued
   * save is known to have moved the floor to `revision`. Waits a short while,
   * because the replay's announcement and the live save's refusal can arrive
   * in either order.
   */
  const waitForOwnReplay = useCallback(
    (sessionId: string, floorNumber: number, revision: string) => {
      const key = `${sessionId}:${floorNumber}`;
      const known = () =>
        ownReplayRevisionsRef.current.get(key)?.has(revision) === true;
      if (known()) return Promise.resolve(true);
      return new Promise<boolean>((resolve) => {
        const waiters = ownReplayWaitersRef.current;
        const check = () => {
          if (!known()) return;
          waiters.delete(check);
          clearTimeout(timer);
          resolve(true);
        };
        const timer = setTimeout(() => {
          waiters.delete(check);
          resolve(false);
        }, 1500);
        waiters.add(check);
      });
    },
    [],
  );

  const performSaveNow = useCallback(
    async (
      renderImage: boolean,
      sessionId: string | undefined,
      capturedBy: CaptureOwner,
    ) => {
      setSaving(true);
      let queuedThisTick = 0;
      let succeededOnline = 0;
      let captureFailedThisTick = false;
      let finishedJobMessage: string | null = null;
      let finishedJobKept = true;
      const tickStartedAt = Date.now();

      const floorPromises = floorsDataRef.current.map(async (fd) => {
        // RA-8056: a floor refused as a revision conflict saves nothing more
        // until the plan is reloaded; its refused edit is already kept.
        if (revisionConflictRef.current.has(fd.clientKey)) return;
        const canvas = fd.canvasRef.current;
        let liveJson: Record<string, unknown> | null = null;
        if (canvas) {
          try {
            liveJson = canvas.toJSON() as Record<string, unknown>;
            // Keep a durable snapshot while the canvas is still alive so
            // unmount/dispose flushes don't POST an empty objects:[].
            if (!isEmptySketchData(liveJson)) {
              fd.sketchSnapshot = liveJson;
            }
          } catch {
            liveJson = null;
          }
        }
        const base = pickSketchDataForSave(liveJson, fd.sketchSnapshot);
        if (!base && fd.damageMarkers.length === 0) return;
        const sketchData = {
          ...withSketchFieldComplete(base ?? { objects: [] }, fd.fieldComplete === true),
          scaleConfig: fd.scaleConfig,
          damageMarkers: fd.damageMarkers,
          ...(fd.roomMoistureCrop
            ? { roomMoistureCrop: fd.roomMoistureCrop }
            : {}),
        };
        const clientUpdatedAt = Date.now();
        // RA-8056: the revision this save is based on. Capture-link saves go
        // to their own route and carry none.
        let baseRevision = captureToken
          ? undefined
          : floorRevisionRef.current.has(fd.clientKey)
            ? (floorRevisionRef.current.get(fd.clientKey) ?? undefined)
            : NEW_FLOOR_REVISION;
        // RA-8197: the session the save was requested under, not the one
        // current when it runs: a reload in between renews the session.
        const editorSessionId = sessionId ?? editorSessionIdRef.current;
        const removalMark = userRemovedRoomsRef.current.get(fd.clientKey) ?? 0;
        const { resolveSketchCaptureAdapter } =
          await import("@/lib/sketch/ingest-roomplan");
        const captureAdapter = resolveSketchCaptureAdapter({ sketchData });

        // RA-8233: only this floor's rooms, so the server does not refuse a
        // measurement for a room that lives on another floor.
        const floorObjects = (sketchData as { objects?: unknown }).objects;
        const floorRoomIds = new Set(
          (Array.isArray(floorObjects)
            ? (floorObjects as Array<{ data?: { id?: unknown } } | null>)
            : []
          )
            .map((o) => o?.data?.id)
            .filter((v): v is string => typeof v === "string"),
        );
        // A room reshaped (or the floor rescaled) after Confirm no longer
        // matches what the technician measured: drop the measurement and put
        // the room back to AI-suggested rather than bind it to the new shape.
        const liveObjects =
          (
            fd.canvasRef.current?.getFabricCanvas() as {
              getObjects: () => unknown[];
            } | null
          )?.getObjects() ?? [];
        for (const pending of [...pendingRoomMeasurementsRef.current.values()]) {
          if (!floorRoomIds.has(pending.fabricObjectId)) continue;
          const live = liveObjects.find(
            (o) =>
              (o as { data?: { id?: unknown } }).data?.id ===
              pending.fabricObjectId,
          ) as { data?: Record<string, unknown> } | undefined;
          const shapeAtConfirm = pendingMeasurementShapeRef.current.get(
            pending.fabricObjectId,
          );
          if (
            live?.data &&
            shapeAtConfirm !== undefined &&
            roomShapeSnapshot(live, fd.scaleConfig?.pxPerMetre) !==
              shapeAtConfirm
          ) {
            pendingRoomMeasurementsRef.current.delete(pending.fabricObjectId);
            pendingMeasurementShapeRef.current.delete(pending.fabricObjectId);
            confirmedFabricObjectIdsRef.current.delete(pending.fabricObjectId);
            live.data.provenance = "ai_suggested";
            setSelectedObj((prev) =>
              prev && prev.id === pending.fabricObjectId
                ? { ...prev, provenance: "ai_suggested" }
                : prev,
            );
            toast.error(
              "The room changed after it was measured. Measure it again and confirm.",
            );
          }
        }
        const sentMeasurements = [
          ...pendingRoomMeasurementsRef.current.values(),
        ].filter((m) => floorRoomIds.has(m.fabricObjectId));

        const body = {
          floorNumber: fd.floor.floorNumber,
          floorLabel: fd.floor.floorLabel,
          sketchType: "structural",
          sketchData,
          moisturePoints: fd.moisturePins,
          backgroundImageUrl: fd.backgroundUrl,
          backgroundImageOpacity: fd.backgroundOpacity,
          backgroundImageScale: fd.backgroundScale ?? undefined,
          backgroundImageOffsetX: fd.backgroundOffsetX ?? undefined,
          backgroundImageOffsetY: fd.backgroundOffsetY ?? undefined,
          requestCanonicalRender: renderImage && !captureMode,
          country,
          captureAdapter,
          confirmUnderlayVerification: fd.fieldComplete === true,
          confirmedFabricObjectIds: [
            ...confirmedFabricObjectIdsRef.current,
          ],
          ...(sentMeasurements.length > 0
            ? { roomMeasurements: sentMeasurements }
            : {}),
          ...(removalMark > 0 ? { userRemovedRooms: true as const } : {}),
        };

        const keepUntilReopened = async () => {
          finishedJobFloorsRef.current.set(fd.clientKey, clientUpdatedAt);
          // A homeowner has no device queue: the drawing stays on the screen.
          if (captureMode || !inspectionId) {
            captureFailedThisTick = true;
            return;
          }
          try {
            await enqueueSketchSave(
              inspectionId,
              { ...body, clientUpdatedAt, baseRevision, editorSessionId },
              { jobFinished: true, capturedBy },
            );
          } catch {
            finishedJobKept = false;
          }
        };
        if (finishedJobFloorsRef.current.has(fd.clientKey)) {
          await keepUntilReopened();
          return;
        }
        const queueForLater = (refusedAsConflict?: true) =>
          enqueueSketchSave(
            inspectionId!,
            {
              ...body,
              clientUpdatedAt,
              baseRevision,
              editorSessionId,
              ...(refusedAsConflict ? { refusedAsConflict } : {}),
            },
            { capturedBy },
          );

        const saveUrl = captureToken
          ? `/api/capture/${captureToken}/sketch`
          : `/api/inspections/${inspectionId}/sketches`;
        try {
          // A homeowner's link has no account. Everyone else sends only as the
          // person who made the edit; a refusal is queued under them below.
          const sendFloor = captureMode ? fetch : sendAs(capturedBy);
          const postFloor = (revisionToSend: string | undefined) =>
            sendFloor(saveUrl, {
              method: "POST",
              headers: {
                "Content-Type": "application/json",
                "x-client-updated-at": String(clientUpdatedAt),
                ...(revisionToSend
                  ? { [FLOOR_REVISION_HEADER]: revisionToSend }
                  : {}),
              },
              body: JSON.stringify(body),
            });
          let res = await postFloor(baseRevision);
          // RA-8197 item 1: refused because this editor's own older queued
          // save for the floor replayed first. That save is superseded by
          // this one, so adopt the revision it produced and send once more.
          // A revision produced by anyone else stays a conflict.
          if (res.status === 409 && !captureToken && inspectionId) {
            const refusal = (await res
              .clone()
              .json()
              .catch(() => null)) as { serverRevision?: unknown } | null;
            const serverRevision = refusal?.serverRevision;
            if (
              isFloorRevisionConflict(refusal) &&
              typeof serverRevision === "string" &&
              (await waitForOwnReplay(
                editorSessionId,
                fd.floor.floorNumber,
                serverRevision,
              ))
            ) {
              baseRevision = serverRevision;
              floorRevisionRef.current.set(fd.clientKey, serverRevision);
              res = await postFloor(baseRevision);
            }
          }
          if (res.ok) {
            if (
              removalMark > 0 &&
              userRemovedRoomsRef.current.get(fd.clientKey) === removalMark
            ) {
              userRemovedRoomsRef.current.delete(fd.clientKey);
            }
            const savedSketch = (await res.json().catch(() => null)) as {
              id?: string;
              revision?: string;
              roomMeasurements?: Array<{
                fabricObjectId?: unknown;
                accepted?: unknown;
              }>;
            } | null;
            // RA-8233: settle the measurements this save carried. A refused
            // one puts the room back to AI-suggested on screen, matching
            // what the server stored and bills.
            const answered = Array.isArray(savedSketch?.roomMeasurements)
              ? (savedSketch.roomMeasurements as Array<{
                  fabricObjectId?: unknown;
                  accepted?: unknown;
                  reason?: unknown;
                }>)
              : [];
            for (const sent of sentMeasurements) {
              const answer = answered.find(
                (a) => a?.fabricObjectId === sent.fabricObjectId,
              );
              if (!answer) continue;
              if (
                pendingRoomMeasurementsRef.current.get(sent.fabricObjectId) ===
                sent
              ) {
                pendingRoomMeasurementsRef.current.delete(sent.fabricObjectId);
                pendingMeasurementShapeRef.current.delete(sent.fabricObjectId);
              }
              const fcMeasure = fd.canvasRef.current?.getFabricCanvas() as {
                getObjects: () => unknown[];
                renderAll: () => void;
              } | null;
              const liveObj = fcMeasure
                ?.getObjects()
                .find(
                  (o) =>
                    (
                      (o as Record<string, unknown>).data as
                        | Record<string, unknown>
                        | undefined
                    )?.id === sent.fabricObjectId,
                ) as Record<string, unknown> | undefined;
              const liveData = liveObj?.data as
                | Record<string, unknown>
                | undefined;
              const captureAdapter = liveData?.captureAdapter;

              if (answer.accepted === true) {
                toast.success(
                  captureAdapter === "homeowner"
                    ? "Homeowner room measurement recorded."
                    : "On-site measurement recorded.",
                  { duration: 3500 },
                );
                continue;
              }
              confirmedFabricObjectIdsRef.current.delete(sent.fabricObjectId);
              if (liveData) {
                liveData.provenance = provenanceAfterRefusedMeasurement(
                  liveData,
                );
                fcMeasure?.renderAll();
              }
              const rolledBack = liveData
                ? provenanceAfterRefusedMeasurement(liveData)
                : "ai_suggested";
              setSelectedObj((prev) =>
                prev && prev.id === sent.fabricObjectId
                  ? {
                      ...prev,
                      provenance:
                        rolledBack === "underlay_reference" ||
                        rolledBack === "ai_suggested"
                          ? rolledBack
                          : prev.provenance,
                    }
                  : prev,
              );
              toast.error(
                roomMeasurementRejectionToast(answer.reason, captureAdapter),
              );
            }
            // RA-8233: show every room as the server stored it, including a
            // room whose measurement an edit invalidated on this save. A room
            // confirmed while this save was in flight waits for its own save.
            const fcSynced = fd.canvasRef.current?.getFabricCanvas() as {
              getObjects: () => unknown[];
              renderAll: () => void;
            } | null;
            if (fcSynced) {
              const inFlightConfirms = new Set(
                [...pendingRoomMeasurementsRef.current.keys()].filter(
                  (pid) => !sentMeasurements.some((s) => s.fabricObjectId === pid),
                ),
              );
              const synced = applyServerRoomProvenance(
                fcSynced.getObjects(),
                (savedSketch as { roomProvenance?: unknown } | null)
                  ?.roomProvenance,
                inFlightConfirms,
              );
              if (synced.length > 0) {
                fcSynced.renderAll();
                const syncedObjects = fcSynced.getObjects();
                setSelectedObj((prev) => {
                  if (!prev || !synced.includes(prev.id)) return prev;
                  const live = syncedObjects.find(
                    (o) =>
                      (o as { data?: { id?: unknown } }).data?.id === prev.id,
                  ) as { data?: { provenance?: unknown } } | undefined;
                  const provenance = live?.data?.provenance;
                  return provenance === "ai_suggested" ||
                    provenance === "operator_measured" ||
                    provenance === "underlay_reference"
                    ? {
                        ...prev,
                        provenance: provenance as SelectedObject["provenance"],
                      }
                    : prev;
                });
                for (const sid of synced) {
                  confirmedFabricObjectIdsRef.current.delete(sid);
                }
              }
            }
            // RA-8056: the next save of this floor is based on this one.
            const savedRevision = readFloorRevision(savedSketch);
            if (!captureToken && savedRevision) {
              floorRevisionRef.current.set(fd.clientKey, savedRevision);
            }
            // This save carried the newest canvas for the floor, so the
            // session's own older queued saves for it are superseded.
            if (inspectionId && !captureMode) {
              void discardSupersededSketchSaves(
                inspectionId,
                fd.floor.floorNumber,
                editorSessionId,
                clientUpdatedAt,
              ).catch(() => undefined);
            }
            if (savedSketch?.id && fd.floor.id.startsWith(uid)) {
              // A locally-created floor cannot accept evidence pins until the
              // server assigns its ClaimSketch id. Keep both the mutable ref
              // used by this save loop and React state in sync so a pin placed
              // immediately after the first save targets the persisted floor.
              const localId = fd.floor.id;
              if (inspectionId) recordPersistedPendingFloor(inspectionId, fd.clientKey, localId, savedSketch.id);
              fd.floor.id = savedSketch.id;
              setFloorsData((prev) =>
                prev.map((candidate) =>
                  candidate.clientKey === fd.clientKey
                    ? {
                        ...candidate,
                        floor: { ...candidate.floor, id: savedSketch.id! },
                      }
                    : candidate,
                ),
              );
            }
            succeededOnline++;
            return;
          }
          if (await isFinishedJobResponse(res)) {
            finishedJobMessage =
              apiErrorMessage(await res.json().catch(() => null)) ??
              FINISHED_JOB_KEPT_ON_SCREEN;
            await keepUntilReopened();
            return;
          }
          // 409 stale = server already has newer state. Do NOT queue — the
          // offline drain would only hit 409 again and risk confusing the UI.
          if (res.status === 409) {
            const payload = (await res.json().catch(() => null)) as {
              stale?: boolean;
            } | null;
            if (payload?.stale === true) return;
            // RA-8056: the floor changed elsewhere after this editor loaded
            // it. Nothing was written. Pause saving this floor, tell the user,
            // and keep the refused edit on the device: queued with its
            // original revision, the replay is refused the same way and lands
            // in the failed list (retry, export, discard), so a reload never
            // throws it away.
            if (isFloorRevisionConflict(payload) && inspectionId) {
              revisionConflictRef.current.add(fd.clientKey);
              setRevisionConflictKeys((prev) =>
                prev.includes(fd.clientKey) ? prev : [...prev, fd.clientKey],
              );
              setRevisionConflictLabels((prev) =>
                prev.includes(fd.floor.floorLabel)
                  ? prev
                  : [...prev, fd.floor.floorLabel],
              );
              try {
                await queueForLater(true);
                queuedThisTick++;
              } catch {
                // IDB unavailable: the edit stays on the open canvas only,
                // and the conflict notice says to keep this tab open.
                setRevisionConflictKept(false);
              }
              return;
            }
          }
          throw new Error(`save ${res.status}`);
        } catch {
          // Capture mode has no offline queue (the queue is bound to the authed
          // sketches route); a failed homeowner save must surface as an error,
          // never as a "Saved" indicator (silent data loss).
          if (captureMode || !inspectionId) {
            captureFailedThisTick = true;
            return;
          }
          // Network failure or non-2xx — queue locally, drain later.
          try {
            await queueForLater();
            queuedThisTick++;
          } catch {
            // Both online save AND IDB enqueue failed — nothing more
            // we can do here. Don't bubble; tickStart timer below
            // surfaces the lack of a fresh savedAt so the user knows
            // something is off.
          }
        }
      });

      await Promise.allSettled(floorPromises);

      if (finishedJobMessage !== null) {
        setFinishedJobNotice({
          message: finishedJobMessage,
          kept: finishedJobKept,
        });
      } else if (finishedJobFloorsRef.current.size > 0) {
        setFinishedJobNotice((notice) =>
          notice ? { ...notice, kept: finishedJobKept } : notice,
        );
      } else if (succeededOnline > 0) {
        setFinishedJobNotice(null);
      }

      // Refresh the offline-pending count from the queue so it reflects
      // ground truth (entries can also get added/removed by the SW
      // drain, by other tabs, or by deeper retries we don't see here).
      try {
        const entries = await getPendingEntries(inspectionId);
        const pendingSketches = entries.filter(isWaitingSketch).length;
        setOfflinePending(pendingSketches);
      } catch {
        // IDB unavailable — fall back to the locally incremented count
        // so the UI still surfaces the immediate enqueue feedback.
        if (queuedThisTick > 0) {
          setOfflinePending((c) => c + queuedThisTick);
        }
      }
      // Only refresh savedAt when at least one floor actually saved online —
      // otherwise the indicator would lie about the save being durable. If
      // everything got queued (authed) the user sees "Offline: N pending"; if a
      // capture-mode save failed (no queue) they see an explicit error.
      const indicator = nextSaveIndicator({
        succeededOnline,
        captureFailedThisTick,
      });
      if (indicator.markSaved) {
        setSavedAt(new Date(tickStartedAt));
        onSketchPersisted?.();
      }
      // In capture mode a failed save is unrecoverable here (no offline queue),
      // so flag it whenever nothing saved online this tick.
      setCaptureSaveFailed(indicator.captureFailed);
      setSaving(false);
    },
    [
      inspectionId,
      country,
      captureMode,
      captureToken,
      recordPersistedPendingFloor,
      uid,
      onSketchPersisted,
      waitForOwnReplay,
    ],
  );

  // RA-8056: saves run one after another. Each sends the revision the one
  // before it returned; two in flight together (a debounced save and a flush
  // for a floor switch or PDF export) would send the same revision, and the
  // second would be refused as a conflict with this editor's own save.
  const saveChainRef = useRef<Promise<void>>(Promise.resolve());
  const performSave = useCallback(
    (
      renderImage = false,
      sessionId: string = editorSessionIdRef.current,
      capturedBy: CaptureOwner = editedByRef.current ?? beginCapture(),
    ) => {
      const run = saveChainRef.current.then(() =>
        performSaveNow(renderImage, sessionId, capturedBy),
      );
      saveChainRef.current = run.catch(() => undefined);
      return run;
    },
    [performSaveNow],
  );
  performSaveRef.current = performSave;

  // RA-8056: a save this editor queued offline and the queue replayed moved
  // the floor to a new revision. Adopt it, but only when this editor is still
  // on the revision that save was based on; anything else is another editor's
  // change and must stay a conflict.
  useEffect(() => {
    if (!inspectionId || captureMode) return;
    const onReplayDetail = (detail: SketchSaveReplayedDetail | undefined) => {
      if (
        !detail ||
        detail.inspectionId !== inspectionId ||
        !detail.editorSessionId ||
        !detail.revision
      ) {
        return;
      }
      // RA-8197 item 1: remember every revision a replay of one of this
      // editor's sessions produced (a save scheduled before a reload keeps
      // its old session), and wake the saves waiting to hear of one.
      const replayKey = `${detail.editorSessionId}:${detail.floorNumber}`;
      const seen = ownReplayRevisionsRef.current.get(replayKey) ?? new Set();
      seen.add(detail.revision);
      ownReplayRevisionsRef.current.set(replayKey, seen);
      for (const wake of [...ownReplayWaitersRef.current]) wake();
      if (detail.editorSessionId !== editorSessionIdRef.current) return;
      const floor = floorsDataRef.current.find(
        (fd) => fd.floor.floorNumber === detail.floorNumber,
      );
      if (!floor) return;
      const revisions = floorRevisionRef.current;
      const current = revisions.has(floor.clientKey)
        ? (revisions.get(floor.clientKey) ?? null)
        : NEW_FLOOR_REVISION;
      if (current === (detail.baseRevision ?? null)) {
        revisions.set(floor.clientKey, detail.revision);
      }
      // RA-7968: a kept copy was accepted, so the job is open again. Send the
      // floor once more only if a newer copy was kept after that one.
      const keptAt = finishedJobFloorsRef.current.get(floor.clientKey);
      if (keptAt !== undefined) {
        finishedJobFloorsRef.current.delete(floor.clientKey);
        if (detail.clientUpdatedAt === null || keptAt > detail.clientUpdatedAt) {
          void performSaveRef.current?.();
        } else if (finishedJobFloorsRef.current.size === 0) {
          setFinishedJobNotice(null);
        }
      }
    };
    const onReplayed = (event: Event) =>
      onReplayDetail((event as CustomEvent<SketchSaveReplayedDetail>).detail);
    window.addEventListener(SKETCH_SAVE_REPLAYED_EVENT, onReplayed);
    // RA-8197 item 1: a save this editor queued can be replayed by another
    // tab holding the drain lock; that tab announces it on this channel.
    let channel: BroadcastChannel | null = null;
    if (typeof BroadcastChannel !== "undefined") {
      try {
        channel = new BroadcastChannel(SKETCH_SAVE_REPLAYED_CHANNEL);
        channel.onmessage = (message: MessageEvent<SketchSaveReplayedDetail>) =>
          onReplayDetail(message.data);
      } catch {
        channel = null;
      }
    }
    return () => {
      window.removeEventListener(SKETCH_SAVE_REPLAYED_EVENT, onReplayed);
      channel?.close();
    };
  }, [inspectionId, captureMode]);

  // PR4b freshness: debounced saves persist sketchData but NOT a fresh render
  // (performSave(false)), so after an edit the stored renderedPngUrl is stale
  // until the next flush. Track that so we can flush one render on unmount.
  const freshnessRef = useRef(createRenderFreshnessTracker());

  const scheduleSave = useCallback(() => {
    if (readonly) return;
    if (!inspectionId && !captureToken) return;
    freshnessRef.current.markEdited();
    const capturedBy = beginCapture();
    editedByRef.current = capturedBy;
    if (saveTimerRef.current) clearTimeout(saveTimerRef.current);
    // RA-8197: bind the save to the session the edit was made in.
    const sessionId = editorSessionIdRef.current;
    pendingSaveSessionRef.current = sessionId;
    saveTimerRef.current = setTimeout(() => {
      saveTimerRef.current = null;
      pendingSaveSessionRef.current = null;
      void performSave(false, sessionId, capturedBy);
    }, 1500);
  }, [readonly, inspectionId, captureToken, performSave]);

  /** Persist all dirty floors NOW; resolves after server acknowledgment so
   * callers (floor switch, PDF export, scope generation) never race the
   * debounce and lose edits (RA-6762). */
  const flushSaveNow = useCallback(async () => {
    if (saveTimerRef.current) {
      clearTimeout(saveTimerRef.current);
      saveTimerRef.current = null;
      pendingSaveSessionRef.current = null;
    }
    if (readonly) return;
    if (!inspectionId && !captureToken) return;
    await performSave(true);
    // A render was just captured — edits are no longer un-rendered.
    freshnessRef.current.markRendered();
  }, [readonly, inspectionId, captureToken, performSave]);

  // PR4b freshness: flush one render on unmount when edits happened since the
  // last render, so navigating away (e.g. to download the canonical report)
  // doesn't leave the report embedding a stale floor image. Refs keep the
  // unmount effect stable while always calling the latest flushSaveNow.
  const flushRef = useRef(flushSaveNow);
  useEffect(() => {
    flushRef.current = flushSaveNow;
  }, [flushSaveNow]);
  useEffect(() => {
    // The tracker is created once and never reassigned, so capturing it at
    // mount is identical to reading it at cleanup (and satisfies the lint rule).
    const freshness = freshnessRef.current;
    return () => {
      if (freshness.shouldFlushOnLeave()) void flushRef.current();
    };
  }, []);

  // RA-1762 / RA-1769 — keep the offline-pending count + failed-entry
  // list fresh. Pending changes when sibling tabs or the SW drain
  // queue entries; failed list grows when MAX_RETRY_COUNT is hit.
  // Cheap polling (5 s) + explicit refresh on `online`.
  useEffect(() => {
    if (!inspectionId) return;
    let cancelled = false;
    // Only the newest read may set the list: an older one can belong to the
    // account that has just been signed out.
    let latestRead = 0;
    const refresh = async () => {
      const read = ++latestRead;
      try {
        const [pending, failed] = await Promise.all([
          getPendingEntries(inspectionId),
          getFailedEntries(inspectionId),
        ]);
        if (cancelled || read !== latestRead) return;
        setOfflinePending(
          pending.filter(isWaitingSketch).length,
        );
        setFailedEntries(failed.filter((e) => e.type === "sketch-save"));
      } catch {
        // IDB unavailable; leave state alone.
      }
    };

    void refresh();
    const onOnline = () => void refresh();
    // The next account must not see, or export, the last one's floor plans.
    const onAccountChange = () => {
      // RA-7968: an edit still waiting for the save delay belongs to the person
      // who made it. Save it as theirs now, before anyone else can draw.
      const editedBy = editedByRef.current;
      if (saveTimerRef.current && editedBy && !isSameSignIn(editedBy)) {
        clearTimeout(saveTimerRef.current);
        saveTimerRef.current = null;
        const sessionId = pendingSaveSessionRef.current ?? undefined;
        pendingSaveSessionRef.current = null;
        void performSaveRef.current?.(false, sessionId, editedBy);
      }
      setFailedEntries([]);
      void refresh();
    };
    window.addEventListener("online", onOnline);
    window.addEventListener(OFFLINE_CONTEXT_EVENT, onAccountChange);
    const interval = window.setInterval(refresh, 5000);

    return () => {
      cancelled = true;
      window.removeEventListener(OFFLINE_CONTEXT_EVENT, onAccountChange);
      window.removeEventListener("online", onOnline);
      clearInterval(interval);
    };
  }, [inspectionId]);

  // RA-1769 — recovery actions for failed sketch saves.
  const handleRetryFailed = useCallback(async (id: string) => {
    try {
      const ok = await retryFailedEntry(id);
      if (ok) {
        setFailedEntries((prev) => prev.filter((e) => e.id !== id));
        toast("Retrying — will sync if reachable");
      } else {
        toast("Entry already removed");
      }
    } catch (err) {
      toast.error(
        err instanceof Error ? err.message : "Retry failed — try again",
      );
    }
  }, []);

  const handleExportFailed = useCallback((entry: SyncQueueEntry) => {
    if (!ownsOfflineEntry(entry)) {
      setFailedEntries([]);
      toast.error("Verify your account to export this save. It is still on this device.");
      return;
    }
    try {
      const payload = entry.payload as Partial<SketchSavePayload> | null;
      const floorLabel =
        payload?.floorLabel ?? `floor-${payload?.floorNumber ?? "?"}`;
      saveFileCopy(
        new Blob([JSON.stringify(entry, null, 2)], { type: "application/json" }),
        `sketch-recovery-${entry.inspectionId}-${floorLabel}-${entry.id}.json`,
      );
      toast.success("Exported — keep this file as your backup");
    } catch (err) {
      toast.error(
        err instanceof Error ? err.message : "Export failed — try again",
      );
    }
  }, []);

  const handleDiscardFailed = useCallback(async (id: string) => {
    if (
      typeof window !== "undefined" &&
      !window.confirm(
        "Discard this failed save? The sketch state will be lost from the queue. " +
          "Export it first if you might want to recover the data later.",
      )
    ) {
      return;
    }
    try {
      await removeFailedEntry(id);
      setFailedEntries((prev) => prev.filter((e) => e.id !== id));
      toast.success("Discarded");
    } catch (err) {
      toast.error(
        err instanceof Error ? err.message : "Could not discard — try again",
      );
    }
  }, []);

  // ── Canvas ready handler ────────────────────────────────
  const clearPendingAfterRestore = useCallback(
    (floorId: string, pending: Record<string, unknown> | null | undefined) => {
      setFloorsData((prev) =>
        prev.map((fd) =>
          fd.floor.id === floorId
            ? {
                ...fd,
                pendingSketchData: null,
                sketchSnapshot: pending ?? fd.sketchSnapshot ?? null,
              }
            : fd,
        ),
      );
    },
    [],
  );

  const applyPendingSketch = useCallback(
    async (
      floorId: string,
      canvas: FabricCanvasRef,
      pending: Record<string, unknown>,
    ) => {
      try {
        const fc = canvas.getFabricCanvas() as {
          getObjects?: () => unknown[];
        } | null;
        const alreadyRestored = (fc?.getObjects?.()?.length ?? 0) > 0;
        if (!alreadyRestored) {
          await canvas.loadFromJSON(pending);
        }
        clearPendingAfterRestore(floorId, pending);
        setHistoryState({
          canUndo: canvas.canUndo,
          canRedo: canvas.canRedo,
        });
      } catch (err) {
        console.error("SketchEditorV2: failed to restore floor plan", err);
        toast.error("Could not restore floor plan drawing");
      }
    },
    [clearPendingAfterRestore],
  );

  const handleCanvasReady = useCallback(
    (floorId: string, canvas: FabricCanvasRef) => {
      let pending: Record<string, unknown> | null | undefined;
      setFabricReady(true);
      const readyFc = canvas.getFabricCanvas() as
        | { viewportTransform?: ArrayLike<number> | null }
        | null;
      if (readyFc) {
        const live = overlayFromDockCanvas(readyFc);
        setOverlayVpt(live);
        if (!dockZoomBaselineRef.current) {
          dockZoomBaselineRef.current = live;
        }
      }
      setFloorsData((prev) =>
        prev.map((fd) => {
          if (fd.floor.id !== floorId) return fd;
          fd.canvasRef.current = canvas;
          pending = fd.pendingSketchData;
          return fd;
        }),
      );
      // SketchCanvas loads initialData during Fabric init; only fall back
      // to loadFromJSON here if the canvas is still empty.
      if (pending) {
        void applyPendingSketch(floorId, canvas, pending);
      } else {
        setHistoryState({ canUndo: canvas.canUndo, canRedo: canvas.canRedo });
      }
    },
    [applyPendingSketch],
  );

  // If API load lands after Fabric onReady (empty canvas), apply pending JSON.
  const restoringFloorIdsRef = useRef(new Set<string>());
  useEffect(() => {
    for (const fd of floorsData) {
      if (!fd.pendingSketchData) continue;
      const canvas = fd.canvasRef.current;
      if (!canvas) continue;
      if (restoringFloorIdsRef.current.has(fd.floor.id)) continue;
      restoringFloorIdsRef.current.add(fd.floor.id);
      void applyPendingSketch(
        fd.floor.id,
        canvas,
        fd.pendingSketchData,
      ).finally(() => {
        restoringFloorIdsRef.current.delete(fd.floor.id);
      });
    }
  }, [floorsData, applyPendingSketch]);

  // ── History ─────────────────────────────────────────────
  const handleUndo = useCallback(() => {
    activeFloor?.canvasRef.current?.undo();
    scheduleSave();
  }, [activeFloor, scheduleSave]);

  const handleRedo = useCallback(() => {
    activeFloor?.canvasRef.current?.redo();
    scheduleSave();
  }, [activeFloor, scheduleSave]);

  // ── Zoom ────────────────────────────────────────────────
  const snapshotDockBaselineFromLive = useCallback(() => {
    if (dockZoomBaselineRef.current) return;
    const raw = activeFloor?.canvasRef.current?.getFabricCanvas() as
      | { viewportTransform?: ArrayLike<number> | null }
      | null
      | undefined;
    if (raw?.viewportTransform && raw.viewportTransform.length >= 6) {
      dockZoomBaselineRef.current = overlayFromDockCanvas(raw);
      return;
    }
    dockZoomBaselineRef.current = { ...overlayVptRef.current };
  }, [activeFloor]);

  const applyZoom = useCallback(
    (factor: number) => {
      // Snapshot the LIVE Fabric matrix (not a stale React identity overlay).
      snapshotDockBaselineFromLive();
      const handle = activeFloor?.canvasRef.current;
      if (typeof handle?.zoomBy === "function" && handle.getFabricCanvas()) {
        setOverlayVpt(handle.zoomBy(factor));
        return;
      }
      const fc = handle?.getFabricCanvas() as {
        getZoom: () => number;
        setZoom: (z: number) => void;
        renderAll: () => void;
        viewportTransform?: ArrayLike<number> | null;
      } | null;
      if (fc && typeof fc.setZoom === "function") {
        setOverlayVpt(applyDockZoom(fc, factor));
        fc.renderAll();
        return;
      }
      const cur = overlayVptRef.current;
      const z = Math.max(DOCK_ZOOM_MIN, Math.min(DOCK_ZOOM_MAX, cur.zoom * factor));
      setOverlayVpt({ ...cur, zoom: z });
    },
    [activeFloor, snapshotDockBaselineFromLive],
  );

  const handleZoomReset = useCallback(() => {
    snapshotDockBaselineFromLive();
    const baseline = dockZoomBaselineRef.current;
    const handle = activeFloor?.canvasRef.current;
    // Always pass the snapshotted pre-Zoom-In matrix — never resetDockZoom(fc)
    // with no baseline (that used to write identity → 2232px).
    if (typeof handle?.resetViewport === "function") {
      setOverlayVpt(handle.resetViewport(baseline));
      return;
    }
    const fc = handle?.getFabricCanvas() as {
      setZoom: (z: number) => void;
      setViewportTransform?: (vpt: number[]) => void;
      renderAll: () => void;
      viewportTransform?: ArrayLike<number> | null;
    } | null;
    if (fc) {
      setOverlayVpt(resetDockZoom(fc, baseline));
      fc.renderAll();
      return;
    }
    if (baseline) setOverlayVpt(baseline);
  }, [activeFloor, snapshotDockBaselineFromLive]);

  const handleViewportChange = useCallback((vpt: OverlayViewport) => {
    setOverlayVpt(vpt);
    if (!dockZoomBaselineRef.current) {
      dockZoomBaselineRef.current = { ...vpt };
    }
  }, []);

  // ── Floor management ────────────────────────────────────
  const handleBeforeSwitch = useCallback(async () => {
    // Durably persist the current floor before switching — flushSaveNow awaits
    // server acknowledgment, unlike the old `await scheduleSave()` which only
    // re-armed the debounce timer and returned immediately (RA-6762).
    await flushSaveNow();
  }, [flushSaveNow]);

  const handleAddFloor = useCallback(() => {
    const newFloorNum = floorsData.length;
    const newFloor: FloorData = {
      floor: {
        id: `${uid}-f${newFloorNum}`,
        floorNumber: newFloorNum,
        floorLabel:
          newFloorNum === 1
            ? "First Floor"
            : newFloorNum === 2
              ? "Second Floor"
              : `Floor ${newFloorNum}`,
      },
      clientKey: allocFloorClientKey(),
      canvasRef: makeFabricCanvas(),
      moisturePins: [],
      evidencePins: [],
      damageMarkers: [],
      backgroundUrl: null,
      backgroundOpacity: 0.35,
      backgroundScale: null,
      backgroundOffsetX: null,
      backgroundOffsetY: null,
      backgroundLockAspect: true,
      scaleConfig: null,
    };
    setFloorsData((prev) => [...prev, newFloor]);
    setActiveIdx(floorsData.length);
  }, [floorsData, uid, allocFloorClientKey]);

  const handleRemoveFloor = useCallback(
    (idx: number) => {
      if (floorsData.length <= 1) return;
      if (pendingPinPhoto || pendingExistingPin || evidenceUploading) {
        toast.error("Finish, back up, or clear the pending photo pin before removing a floor");
        return;
      }
      setFloorsData((prev) => prev.filter((_, i) => i !== idx));
      setActiveIdx((prev) => Math.min(prev, floorsData.length - 2));
    },
    [evidenceUploading, floorsData, pendingExistingPin, pendingPinPhoto],
  );

  // ── Background ──────────────────────────────────────────
  const handleApplyBackground = useCallback(
    (
      url: string,
      opacity: number,
      reference?: UnderlayReferenceBinding,
    ) => {
      setUnderlayReference(reference ?? null);
      setFloorsData((prev) =>
        prev.map((fd, i) =>
          i === activeIdx
            ? {
                ...fd,
                backgroundUrl: url,
                backgroundOpacity: opacity,
                // A freshly applied underlay starts at the fit-to-width baseline.
                backgroundScale: null,
                backgroundOffsetX: null,
                backgroundOffsetY: null,
                backgroundLockAspect: true,
              }
            : fd,
        ),
      );
      scheduleSave();
    },
    [activeIdx, scheduleSave],
  );

  // PR4b: reposition/scale controls patch the active floor's underlay transform.
  const handleAdjustBackground = useCallback(
    (
      patch: Partial<{
        backgroundScale: number | null;
        backgroundOffsetX: number | null;
        backgroundOffsetY: number | null;
        backgroundLockAspect: boolean;
      }>,
    ) => {
      setFloorsData((prev) =>
        prev.map((fd, i) => (i === activeIdx ? { ...fd, ...patch } : fd)),
      );
      scheduleSave();
    },
    [activeIdx, scheduleSave],
  );

  const handleClearBackground = useCallback(() => {
    setUnderlayReference(null);
    setFloorsData((prev) =>
      prev.map((fd, i) =>
        i === activeIdx ? { ...fd, backgroundUrl: null } : fd,
      ),
    );
    scheduleSave();
  }, [activeIdx, scheduleSave]);

  // ── Moisture pins ───────────────────────────────────────
  const handleMoisturePinsChange = useCallback(
    (pins: MoisturePin[]) => {
      setFloorsData((prev) =>
        prev.map((fd, i) =>
          i === activeIdx ? { ...fd, moisturePins: pins } : fd,
        ),
      );
      scheduleSave();
    },
    [activeIdx, scheduleSave],
  );

  const handleDamageMarkersChange = useCallback(
    (markers: DamageMarker[]) => {
      setFloorsData((prev) =>
        prev.map((fd, i) =>
          i === activeIdx ? { ...fd, damageMarkers: markers } : fd,
        ),
      );
      scheduleSave();
    },
    [activeIdx, scheduleSave],
  );

  const resolveDamageMarkerRoom = useCallback(
    (x: number, y: number) => {
      const canvas = floorsDataRef.current[activeIdx]?.canvasRef.current;
      const fc = canvas?.getFabricCanvas() as
        | { getObjects?: () => unknown[] }
        | null
        | undefined;
      const rooms = roomsFromFabricObjects(fc?.getObjects?.() ?? []);
      return findContainingRoom(x, y, rooms)?.label ?? "";
    },
    [activeIdx],
  );

  const investigationOverlay = useMemo(
    () =>
      viewMode === "investigation" && activeFloor
        ? buildInvestigationOverlay({
            moisturePins: activeFloor.moisturePins,
            damageMarkers: activeFloor.damageMarkers,
            evidencePins: activeFloor.evidencePins,
            width: viewport.width,
            height: viewport.height,
            resolveRoomLabel: resolveDamageMarkerRoom,
          })
        : null,
    [
      viewMode,
      activeFloor,
      viewport.width,
      viewport.height,
      resolveDamageMarkerRoom,
    ],
  );

  const persistEvidencePin = useCallback(
    async (
      coords: {
        x: number;
        y: number;
        nx: number;
        ny: number;
      },
      photo: ExistingEvidencePhoto,
      pinKey: string,
      details: {
        capturedBy: CaptureOwner;
        captureSource: "camera" | "import";
        fileName?: string;
        fileSizeBytes?: number;
      },
    ) => {
      if (!inspectionId || captureMode) return;
      const clientKey = floorsDataRef.current[activeIdx]?.clientKey;
      const stillCurrent = () => inspectionIdRef.current === inspectionId &&
        activeIdxRef.current === activeIdx &&
        floorsDataRef.current[activeIdx]?.clientKey === clientKey;
      if (!clientKey || !stillCurrent()) throw new Error("Return to the original job and floor before pinning this photo");
      const sketchId = floorsDataRef.current[activeIdx]?.floor.id;
      if (!sketchId || sketchId.startsWith(uid)) {
        await flushSaveNow();
      }
      const persistedId = floorsDataRef.current[activeIdx]?.floor.id;
      if (!persistedId || persistedId.startsWith(uid)) throw new Error("Save this floor before attaching a photo pin");
      if (!stillCurrent()) throw new Error("Return to the original job and floor before pinning this photo");

      const pinRes = await sendAs(details.capturedBy)(
        `/api/inspections/${inspectionId}/sketches/${persistedId}/evidence-pins`,
        {
          method: "POST",
          headers: { "Content-Type": "application/json", "Idempotency-Key": pinKey },
          body: JSON.stringify({
            kind: photo.mimeType?.startsWith("video/") ? "video" : "photo",
            x: coords.x,
            y: coords.y,
            nx: coords.nx,
            ny: coords.ny,
            inspectionPhotoId: photo.id,
            fileUrl: photo.url,
            thumbnailUrl: photo.thumbnailUrl ?? photo.url,
            fileName: details.fileName,
            fileMimeType: photo.mimeType,
            fileSizeBytes: details.fileSizeBytes,
            caption: photo.description || photo.location || null,
            captureSource: details.captureSource,
          }),
        },
      );
      if (await isFinishedJobResponse(pinRes)) {
        throw new Error(
          apiErrorMessage(await pinRes.json().catch(() => null)) ?? FINISHED_JOB_KEPT_ON_SCREEN,
        );
      }
      if (!pinRes.ok) throw new Error(`Photo attached to job, but floor pin failed (${pinRes.status})`);
      const pinJson = (await pinRes.json()) as { pin?: EvidencePinView };
      if (!pinJson.pin?.id) throw new Error("Photo attached to job, but floor pin was not verified");
      if (!stillCurrent()) throw new Error("Photo pin may have saved. Return to its floor and retry verification.");
      setFloorsData((prev) =>
        prev.map((fd, i) =>
          i === activeIdx && fd.clientKey === clientKey && fd.floor.id === persistedId
            ? { ...fd, evidencePins: [...fd.evidencePins, pinJson.pin!] }
            : fd,
        ),
      );
    },
    [activeIdx, captureMode, flushSaveNow, inspectionId, uid],
  );

  const placePendingPinPhoto = useCallback(async (pending: NonNullable<typeof pendingPinPhoto>) => {
    if (!inspectionId || captureMode || evidenceUploading) return;
    const targetIsCurrent = () => inspectionIdRef.current === pending.inspectionId &&
      activeIdxRef.current === pending.floorIndex &&
      floorsDataRef.current[pending.floorIndex]?.clientKey === pending.floorClientKey;
    if (!targetIsCurrent()) {
      toast.error("Return to the original job and floor before retrying this photo pin");
      return;
    }
    setEvidenceUploading(true);
    try {
      const preparedFile = pending.preparedFile ?? await prepareInspectionPhoto(pending.file);
      setPendingPinPhoto((current) => current?.key === pending.key ? { ...current, preparedFile } : current);
      let verifiedPhoto = pending.verifiedPhoto;
      if (!verifiedPhoto) {
        const saved = await uploadInspectionPhoto(inspectionId, preparedFile, pending.key, sendAs(pending.capturedBy), { location: "Floor plan pin" });
        verifiedPhoto = {
          id: saved.id,
          url: saved.url,
          thumbnailUrl: typeof saved.thumbnailUrl === "string" ? saved.thumbnailUrl : null,
          location: "Floor plan pin",
          mimeType: typeof saved.mimeType === "string" ? saved.mimeType : preparedFile.type,
        };
        setPendingPinPhoto((current) => current?.key === pending.key ? { ...current, preparedFile, verifiedPhoto } : current);
      }
      if (!targetIsCurrent()) throw new Error("Photo is on the job, but its original floor is no longer active. Keep the original copy.");
      // A previous pin POST may have committed before its response was lost.
      // Read this floor's pins before repeating that POST; a failed read keeps
      // the original photo and pending coordinates available for retry.
      if (pending.verifiedPhoto) {
        const sketchId = floorsDataRef.current[pending.floorIndex]?.floor.id;
        if (sketchId && !sketchId.startsWith(uid)) {
          const pinLookup = new URLSearchParams({ inspectionPhotoId: verifiedPhoto.id, x: String(pending.coords.x), y: String(pending.coords.y) });
          const readback = await fetch(`/api/inspections/${inspectionId}/sketches/${sketchId}/evidence-pins?${pinLookup}`, { cache: "no-store" });
          if (!readback.ok) throw new Error("Photo is on the job, but floor pin readback failed. Retry when connected.");
          const listed = (await readback.json()) as { pins?: EvidencePinView[] };
          if (!Array.isArray(listed.pins)) throw new Error("Floor pin readback was invalid. Keep the pending photo.");
          if (!targetIsCurrent()) throw new Error("Floor changed during pin verification. Return to its original floor and retry.");
          const existing = listed.pins.find((pin) => pin.inspectionPhotoId === verifiedPhoto.id &&
            Math.abs(pin.x - pending.coords.x) < 0.001 && Math.abs(pin.y - pending.coords.y) < 0.001);
          if (existing) {
            setFloorsData((prev) => prev.map((fd, i) => i === pending.floorIndex && fd.clientKey === pending.floorClientKey && fd.floor.id === sketchId && !fd.evidencePins.some((pin) => pin.id === existing.id)
              ? { ...fd, evidencePins: [...fd.evidencePins, existing] } : fd));
            setExistingEvidencePhotos((prev) => prev.some((photo) => photo.id === verifiedPhoto.id) ? prev : [verifiedPhoto, ...prev]);
            setPendingPinPhoto((current) => current?.key === pending.key ? null : current);
            toast.success("Photo pin verified on this floor");
            return;
          }
        }
      }
      await persistEvidencePin(pending.coords, verifiedPhoto, `pin-${pending.key}`, {
        capturedBy: pending.capturedBy, captureSource: "camera", fileName: preparedFile.name, fileSizeBytes: preparedFile.size,
      });
      if (!targetIsCurrent()) throw new Error("Photo pin may have saved. Return to its floor and retry verification.");
      setExistingEvidencePhotos((prev) => prev.some((photo) => photo.id === verifiedPhoto.id) ? prev : [verifiedPhoto, ...prev]);
      setPendingPinPhoto((current) => current?.key === pending.key ? null : current);
      toast.success("Photo attached and pinned to this floor");
    } catch (cause) {
      const error = cause instanceof Error ? cause.message : "Photo pin was not verified";
      setPendingPinPhoto((current) => current?.key === pending.key ? { ...current, error } : current);
      toast.error(error);
    } finally {
      setEvidenceUploading(false);
    }
  }, [captureMode, evidenceUploading, inspectionId, persistEvidencePin, uid]);

  const handleEvidencePlace = useCallback(async (coords: { x: number; y: number; nx: number; ny: number; file: File }) => {
    if (!inspectionId || captureMode || pendingPinPhoto || pendingExistingPin || evidenceUploading) return;
    const pending = {
      coords: { x: coords.x, y: coords.y, nx: coords.nx, ny: coords.ny },
      floorIndex: activeIdx,
      floorId: floorsData[activeIdx].floor.id,
      floorClientKey: floorsData[activeIdx].clientKey,
      inspectionId,
      capturedBy: beginCapture(),
      file: coords.file,
      key: `photo-${crypto.randomUUID()}`,
    };
    setPendingPinPhoto(pending);
    await placePendingPinPhoto(pending);
  }, [activeIdx, captureMode, evidenceUploading, floorsData, inspectionId, pendingExistingPin, pendingPinPhoto, placePendingPinPhoto]);

  const placePendingExistingPin = useCallback(async (pending: NonNullable<typeof pendingExistingPin>) => {
    if (!inspectionId || captureMode || evidenceUploading) return;
    const targetIsCurrent = () => inspectionIdRef.current === pending.inspectionId &&
      activeIdxRef.current === pending.floorIndex &&
      floorsDataRef.current[pending.floorIndex]?.clientKey === pending.floorClientKey;
    if (!targetIsCurrent()) {
      toast.error("Return to the original job and floor before retrying this pin");
      return;
    }
    setEvidenceUploading(true);
    try {
      const sketchId = floorsDataRef.current[pending.floorIndex]?.floor.id;
      if (sketchId && !sketchId.startsWith(uid)) {
        // A lost POST response may have created the pin. A scoped read is
        // required before any retry, including when the photo was already on
        // this job before the technician selected it.
        const pinLookup = new URLSearchParams({ inspectionPhotoId: pending.photo.id, x: String(pending.coords.x), y: String(pending.coords.y) });
        const readback = await fetch(`/api/inspections/${inspectionId}/sketches/${sketchId}/evidence-pins?${pinLookup}`, { cache: "no-store" });
        if (!readback.ok) throw new Error("Could not verify this floor's pins. Keep the pending selection and retry.");
        const listed = (await readback.json()) as { pins?: EvidencePinView[] };
        if (!Array.isArray(listed.pins)) throw new Error("Floor pin readback was invalid. Keep the pending selection.");
        if (!targetIsCurrent()) throw new Error("Floor changed during pin verification. Return and retry.");
        const existing = listed.pins.find((pin) => pin.inspectionPhotoId === pending.photo.id &&
          Math.abs(pin.x - pending.coords.x) < 0.001 && Math.abs(pin.y - pending.coords.y) < 0.001);
        if (existing) {
          setFloorsData((prev) => prev.map((fd, i) => i === pending.floorIndex && fd.clientKey === pending.floorClientKey && fd.floor.id === sketchId && !fd.evidencePins.some((pin) => pin.id === existing.id)
            ? { ...fd, evidencePins: [...fd.evidencePins, existing] } : fd));
          setPendingExistingPin((current) => current?.key === pending.key ? null : current);
          toast.success("Existing photo pin verified on this floor");
          return;
        }
      }
      if (!targetIsCurrent()) throw new Error("Return to the original job and floor before pinning this photo");
      await persistEvidencePin(pending.coords, pending.photo, pending.key, { capturedBy: pending.capturedBy, captureSource: "import" });
      if (!targetIsCurrent()) throw new Error("Pin may have saved. Return to its floor and retry verification.");
      setPendingExistingPin((current) => current?.key === pending.key ? null : current);
      toast.success("Existing photo pinned to this floor");
    } catch (cause) {
      const error = cause instanceof Error ? cause.message : "Existing photo pin was not verified";
      setPendingExistingPin((current) => current?.key === pending.key ? { ...current, error } : current);
      toast.error(error);
    } finally {
      setEvidenceUploading(false);
    }
  }, [captureMode, evidenceUploading, inspectionId, persistEvidencePin, uid]);

  const handleExistingEvidencePlace = useCallback(async (coords: {
    x: number; y: number; nx: number; ny: number; photo: ExistingEvidencePhoto;
  }) => {
    if (!inspectionId || captureMode || pendingPinPhoto || pendingExistingPin || evidenceUploading) return;
    const pending = {
      key: `pin-${crypto.randomUUID()}`,
      coords: { x: coords.x, y: coords.y, nx: coords.nx, ny: coords.ny },
      floorIndex: activeIdx,
      floorId: floorsData[activeIdx].floor.id,
      floorClientKey: floorsData[activeIdx].clientKey,
      inspectionId,
      capturedBy: beginCapture(),
      photo: coords.photo,
    };
    setPendingExistingPin(pending);
    await placePendingExistingPin(pending);
  }, [activeIdx, captureMode, evidenceUploading, floorsData, inspectionId, pendingExistingPin, pendingPinPhoto, placePendingExistingPin]);

  const savePendingPinPhotoCopy = () => {
    if (!pendingPinPhoto) return;
    const url = URL.createObjectURL(pendingPinPhoto.file);
    const link = document.createElement("a");
    link.href = url;
    link.download = pendingPinPhoto.file.name;
    link.click();
    window.setTimeout(() => URL.revokeObjectURL(url), 60_000);
  };

  const discardPendingPinPhoto = () => {
    if (!pendingPinPhoto || evidenceUploading || pinIsSomeoneElses) return;
    if (!window.confirm("The photo or pin may already be on this job. Save an original copy and check the job photo list before capturing it again. Clear this local pending selection?")) return;
    setPendingPinPhoto(null);
  };

  const discardPendingExistingPin = () => {
    if (!pendingExistingPin || evidenceUploading || pinIsSomeoneElses) return;
    if (!window.confirm("The pin may already be on this floor. Check the floor plan before placing this photo again. Clear this pending selection?")) return;
    setPendingExistingPin(null);
  };

  // RA-8088: move and delete change the screen first. When the server refuses
  // or cannot be reached, put the pin back and say so; otherwise the technician
  // believes a pin is gone (or moved) that is still on the report.
  //
  // Requests for one pin run one at a time, so the server always ends on the
  // last request and the screen can be put back to a known state: `saved`, the
  // last position the server accepted. While a request runs, newer moves
  // replace `queued` (only the newest is sent next), and a delete waits for
  // the running request, so a late response can never undo a newer edit.
  const pinSyncRef = useRef(
    new Map<
      string,
      {
        saved: Pick<EvidencePinView, "x" | "y" | "nx" | "ny">;
        queued?: { x: number; y: number; nx: number; ny: number; w: number; h: number };
        done: Promise<void>;
      }
    >(),
  );

  const handleEvidenceMove = useCallback(
    async (id: string, x: number, y: number, nx: number, ny: number) => {
      const sketchId = floorsData[activeIdx]?.floor.id;
      const previous = floorsData[activeIdx]?.evidencePins.find((p) => p.id === id);
      setFloorsData((prev) =>
        prev.map((fd, i) =>
          i === activeIdx
            ? {
                ...fd,
                evidencePins: fd.evidencePins.map((p) =>
                  p.id === id ? { ...p, x, y, nx, ny } : p,
                ),
              }
            : fd,
        ),
      );
      if (!inspectionId || !sketchId || sketchId.startsWith(uid)) return;
      const syncs = pinSyncRef.current;
      const next = { x, y, nx, ny, w: width, h: height };
      const running = syncs.get(id);
      if (running) {
        running.queued = next;
        return;
      }
      const state: NonNullable<ReturnType<typeof syncs.get>> = {
        saved: previous
          ? { x: previous.x, y: previous.y, nx: previous.nx, ny: previous.ny }
          : { x, y, nx, ny },
        queued: next,
        done: Promise.resolve(),
      };
      syncs.set(id, state);

      const sendOne = async (c: NonNullable<typeof state.queued>) => {
        const fail = (message: string) => {
          // Only undo this request: if the pin shows other coordinates, a newer
          // move owns the screen.
          setFloorsData((prev) =>
            prev.map((fd) =>
              fd.floor.id === sketchId
                ? {
                    ...fd,
                    evidencePins: fd.evidencePins.map((p) =>
                      p.id === id && p.x === c.x && p.y === c.y && p.nx === c.nx && p.ny === c.ny
                        ? { ...p, ...state.saved }
                        : p,
                    ),
                  }
                : fd,
            ),
          );
          toast.error(message);
        };
        let res: Response;
        try {
          res = await fetch(
            `/api/inspections/${inspectionId}/sketches/${sketchId}/evidence-pins/${id}`,
            {
              method: "PATCH",
              headers: { "Content-Type": "application/json" },
              body: JSON.stringify({
                x: c.x,
                y: c.y,
                nx: c.nx,
                ny: c.ny,
                canvasWidth: c.w,
                canvasHeight: c.h,
              }),
            },
          );
        } catch {
          fail("Photo pin not moved: no connection. It is back in its saved place.");
          return;
        }
        if (!res.ok) {
          fail(`Photo pin not moved (${res.status}). It is back in its saved place.`);
          return;
        }
        state.saved = { x: c.x, y: c.y, nx: c.nx, ny: c.ny };
        let updated:
          | {
              sketchRoomId?: string | null;
              roomName?: string | null;
              captureAdapter?: string | null;
            }
          | undefined;
        try {
          updated = ((await res.json()) as { pin?: typeof updated }).pin;
        } catch {
          // The move saved; only the room label refresh is lost.
          return;
        }
        if (!updated) return;
        const room = updated;
        setFloorsData((prev) =>
          prev.map((fd) =>
            fd.floor.id === sketchId
              ? {
                  ...fd,
                  evidencePins: fd.evidencePins.map((p) =>
                    p.id === id
                      ? {
                          ...p,
                          sketchRoomId: room.sketchRoomId ?? null,
                          roomName: room.roomName ?? null,
                          captureAdapter: room.captureAdapter ?? null,
                        }
                      : p,
                  ),
                }
              : fd,
          ),
        );
      };

      state.done = (async () => {
        try {
          while (state.queued) {
            const c = state.queued;
            state.queued = undefined;
            await sendOne(c);
          }
        } finally {
          if (syncs.get(id) === state) syncs.delete(id);
        }
      })();
      await state.done;
    },
    [activeIdx, floorsData, height, inspectionId, uid, width],
  );

  // RA-8396: the red X on an evidence pin used to delete it in one click.
  const evidenceRemoveConfirm = useConfirmDialog();
  const askEvidenceRemove = evidenceRemoveConfirm.ask;

  const handleEvidenceRemove = useCallback(
    async (id: string) => {
      const sketchId = floorsData[activeIdx]?.floor.id;
      const pinsBefore = floorsData[activeIdx]?.evidencePins ?? [];
      const removedIndex = pinsBefore.findIndex((p) => p.id === id);
      const removed = removedIndex >= 0 ? pinsBefore[removedIndex] : undefined;
      // Ask before anything changes: Cancel leaves the pin and sends no request.
      const caption = removed?.caption?.trim();
      const pinName = caption
        ? `“${caption}”`
        : removed?.roomName
          ? `the photo pin in ${removed.roomName}`
          : "this photo pin";
      const ok = await askEvidenceRemove({
        title: "Remove evidence pin?",
        description: `Removing ${pinName} takes it off the floor plan, and the link between that photo and this spot on the plan is lost. The photo stays in the job's photo list, but you would need to pin it again.`,
        confirmLabel: "Remove pin",
        destructive: true,
      });
      if (!ok) return;
      setFloorsData((prev) =>
        prev.map((fd, i) =>
          i === activeIdx
            ? {
                ...fd,
                evidencePins: fd.evidencePins.filter((p) => p.id !== id),
              }
            : fd,
        ),
      );
      if (!inspectionId || !sketchId || sketchId.startsWith(uid)) return;
      // A move still on its way is dropped or finished first, so the server
      // sees the requests in order and we know where it holds the pin.
      const running = pinSyncRef.current.get(id);
      if (running) {
        running.queued = undefined;
        await running.done;
      }
      const restore = (message: string) => {
        if (removed) {
          const back = running ? { ...removed, ...running.saved } : removed;
          setFloorsData((prev) =>
            prev.map((fd) =>
              fd.floor.id === sketchId && !fd.evidencePins.some((p) => p.id === id)
                ? {
                    ...fd,
                    evidencePins: [
                      ...fd.evidencePins.slice(0, removedIndex),
                      back,
                      ...fd.evidencePins.slice(removedIndex),
                    ],
                  }
                : fd,
            ),
          );
        }
        toast.error(message);
      };
      let res: Response;
      try {
        res = await fetch(
          `/api/inspections/${inspectionId}/sketches/${sketchId}/evidence-pins/${id}`,
          { method: "DELETE" },
        );
      } catch {
        restore("Photo pin not deleted: no connection. It is still on the report.");
        return;
      }
      if (!res.ok) {
        restore(`Photo pin not deleted (${res.status}). It is still on the report.`);
      }
    },
    [activeIdx, askEvidenceRemove, floorsData, inspectionId, uid],
  );

  // ── Scale calibration ───────────────────────────────────
  const handleCalibrate = useCallback(
    (config: ScaleConfig) => {
      setFloorsData((prev) =>
        prev.map((fd, i) =>
          i === activeIdx
            ? {
                ...fd,
                // RA-8237: keep the replaced calibration as source history.
                scaleConfig: withCalibrationHistory(
                  fd.scaleConfig,
                  config,
                  new Date().toISOString(),
                ),
              }
            : fd,
        ),
      );
      scheduleSave();
    },
    [activeIdx, scheduleSave],
  );

  // ── PDF export ───────────────────────────────────────────
  const handleExportPdf = useCallback(async () => {
    if (exportingPdf) return;
    setExportingPdf(true);
    try {
      // RA-6762: durably persist all floors before exporting so the PDF
      // reflects the latest edits (and the server-side sketch is current).
      await flushSaveNow();
      const floorPayload = floorsData
        .map((fd) => {
          const canvas = fd.canvasRef.current;
          // Use the handle's toDataURL (export firewall + content crop), never
          // the raw Fabric canvas — that would leak the underlay and include
          // empty viewport void in the PDF.
          if (!canvas) return null;
          return {
            label: fd.floor.floorLabel,
            pngDataUrl: canvas.toDataURL({ format: "png" }),
            fabricJson: canvas.toJSON(),
            roomMoistureCrop: fd.roomMoistureCrop ?? null,
            moisturePins: fd.moisturePins,
            damageMarkers: fd.damageMarkers,
          };
        })
        .filter(Boolean);

      if (!floorPayload.length) {
        toast.error("Nothing to export — add a room or underlay first");
        return;
      }
      const res = await fetch(`/api/inspections/${inspectionId}/sketches/pdf`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ floors: floorPayload }),
      });
      if (!res.ok) {
        const errBody = (await res.json().catch(() => null)) as {
          error?: string;
          message?: string;
        } | null;
        toast.error(
          errBody?.message ??
            errBody?.error ??
            `PDF export failed (${res.status})`,
        );
        return;
      }
      const blob = await res.blob();
      const url = URL.createObjectURL(blob);
      const a = document.createElement("a");
      a.href = url;
      a.download = `sketch-${inspectionId?.slice(-8) ?? "export"}.pdf`;
      a.click();
      setTimeout(() => URL.revokeObjectURL(url), 10_000);
      toast.success("Floor plan PDF downloaded");
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "PDF export failed");
    } finally {
      setExportingPdf(false);
    }
  }, [floorsData, inspectionId, exportingPdf, flushSaveNow]);

  const handleExportFloorPng = useCallback(() => {
    if (!activeFloor) {
      toast.error("No active floor");
      return;
    }
    const canvas = activeFloor.canvasRef.current?.getFabricCanvas() as
      | Parameters<typeof exportSketchPng>[0]
      | null
      | undefined;
    if (!canvas) {
      toast.error("Canvas not ready");
      return;
    }
    try {
      const dataUrl = exportSketchPng(canvas);
      const a = document.createElement("a");
      a.href = dataUrl;
      a.download = `floor-plan-${activeFloor.floor.floorLabel || "export"}.png`;
      a.click();
      toast.success("Floor plan PNG downloaded");
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "PNG export failed");
    }
  }, [activeFloor]);

  // ── RA-1607: Import hand-drawn sketch via Claude Vision ─
  const runRoomImport = useCallback(
    async ({
      send,
      failureMessage,
      emptyReferenceMessage,
    }: {
      send: () => Promise<Response>;
      failureMessage: (
        status: number,
        body: unknown,
        retryAfter: string | null,
      ) => string;
      /** RA-8236: set for a reference read, whose caller shows the error. */
      emptyReferenceMessage?: string;
    }) => {
      if (!inspectionId) return;
      const loadingToast = toast.loading("Reading sketch image…");
      try {
        const res = await send();
        const body = (await res.json().catch(() => ({}))) as {
          rooms?: {
            id?: string;
            label: string;
            vertices: { x: number; y: number }[];
          }[];
          reader?: { vendor: "anthropic" | "abliteration"; model: string };
          primaryFailure?: { reason: string; detail?: string };
          outcome?: unknown;
        };
        if (!res.ok) {
          const msg = failureMessage(
            res.status,
            body,
            res.headers.get("Retry-After"),
          );
          throw new Error(msg);
        }
        const { reader, primaryFailure } = body;
        // RA-8618: the reader's own message and dropped-room count.
        const outcome = summariseReaderOutcome(body.outcome);
        if (!body.rooms?.length) {
          if (emptyReferenceMessage) {
            throw new Error(
              outcome ? emptyImportMessage(outcome) : emptyReferenceMessage,
            );
          }
          const emptyMsg = emptyImportMessage(outcome);
          toast.error(emptyMsg);
          throw new Error(emptyMsg);
        }

        const fc = activeFloor?.canvasRef.current?.getFabricCanvas() as {
          add: (...objs: unknown[]) => void;
          renderAll: () => void;
          getObjects: () => { data?: { id?: string } }[];
        } | null;
        if (!fc) {
          toast.error("Canvas not ready — try import again in a moment.");
          throw new Error("Canvas not ready");
        }

        // RA-8236: a replayed read returns the same ids; never place one twice.
        const rooms = omitRoomsAlreadyOnCanvas(
          body.rooms,
          new Set(
            fc
              .getObjects()
              .map((o) => o.data?.id)
              .filter((id): id is string => Boolean(id)),
          ),
        );
        if (rooms.length === 0) {
          toast("These suggested rooms are already on the plan.");
          return 0;
        }

        const vendor = reader?.vendor ?? "anthropic";
        setImportSketchBanner({
          roomCount: rooms.length,
          vendor,
          primaryFailureDetail: primaryFailure?.detail ?? primaryFailure?.reason,
        });

        const droppedNote = droppedRoomsNote(outcome);
        const withDropped = (msg: string) =>
          droppedNote ? `${msg} ${droppedNote}` : msg;
        if (reader?.vendor === "abliteration") {
          toast(
            withDropped(
              primaryFailure
                ? "Primary reader was busy — rooms came from the backup reader. Measure and confirm each on site before billing."
                : "Rooms imported via the backup reader — measure and confirm each on site before billing.",
            ),
            { duration: 6000 },
          );
        } else {
          toast.success(
            withDropped(
              `Imported ${rooms.length} room${rooms.length === 1 ? "" : "s"} — measure and confirm each before billing.`,
            ),
            { duration: droppedNote ? 8000 : 5000 },
          );
        }

        const fabric = await import("fabric");
        const FabricPolygon = (
          fabric as unknown as {
            Polygon: new (
              pts: { x: number; y: number }[],
              opts: object,
            ) => unknown;
          }
        ).Polygon;
        const FabricText = (
          fabric as unknown as {
            IText: new (text: string, opts: object) => unknown;
          }
        ).IText;

        rooms.forEach((room, i) => {
          const color = ROOM_COLORS[i % ROOM_COLORS.length];
          const pts = room.vertices.map((v) => ({
            x: v.x * width,
            y: v.y * height,
          }));
          // RA-8237: size at this floor's calibrated scale, not 100 px/m.
          const areaM2 =
            canonicalRoomAreaFields(
              { type: "polygon", points: pts, data: {} },
              activeFloor?.scaleConfig?.pxPerMetre ?? DEFAULT_PX_PER_METRE,
            )?.areaM2 ?? 0;

          const polygon = new FabricPolygon(pts, {
            fill: color.fill,
            stroke: color.stroke,
            strokeWidth: 2,
            selectable: true,
            evented: true,
            data: {
              id: room.id ?? `imported-${Date.now()}-${i}`,
              label: room.label,
              type: "room",
              // RA-7611: Vision-imported geometry is an AI suggestion until a
              // technician confirms it. Distinct from underlay_reference (plans /
              // pending LiDAR) so Confirm can keep correction history on SketchRoom.
              provenance: "ai_suggested",
              captureAdapter: "cloud_ai",
              areaM2,
              areaSource: GEOMETRY_AREA_SOURCE,
              originalAreaM2: areaM2,
              originalPoints: pts,
              originalLabel: room.label,
              correctionHistory: [],
            },
          });

          const cx = pts.reduce((s, p) => s + p.x, 0) / pts.length;
          const cy = pts.reduce((s, p) => s + p.y, 0) / pts.length;
          const label = new FabricText(room.label, {
            left: cx,
            top: cy,
            originX: "center",
            originY: "center",
            fontSize: 13,
            fill: color.stroke,
            selectable: true,
            evented: true,
            data: { id: `imported-label-${Date.now()}-${i}`, type: "text" },
          });

          fc.add(polygon, label);
        });

        fc.renderAll();
        // Flush immediately so the ai_suggested SketchRoom row exists before
        // Confirm. A debounced save here coalesces with Confirm within 1.5 s
        // into one POST that already carries operator_measured.
        await flushSaveNow();

        const firstRoomId = rooms[0]?.id;
        if (firstRoomId && fc) {
          const canvasApi = fc as unknown as {
            getObjects: () => unknown[];
            setActiveObject: (o: unknown) => void;
            renderAll: () => void;
          };
          const firstPoly = canvasApi
            .getObjects()
            .find(
              (o) =>
                (o as { data?: { id?: string; type?: string } }).data?.id ===
                  firstRoomId &&
                (o as { data?: { type?: string } }).data?.type === "room",
            );
          if (firstPoly) {
            canvasApi.setActiveObject(firstPoly);
            canvasApi.renderAll();
            const sel = fabricObjectToSelected(
              firstPoly as Parameters<typeof fabricObjectToSelected>[0],
              activeFloor?.scaleConfig?.pxPerMetre ?? DEFAULT_PX_PER_METRE,
            );
            if (sel) setSelectedObj(sel);
          }
        }
        return rooms.length;
      } finally {
        toast.dismiss(loadingToast);
      }
    },
    [inspectionId, activeFloor, width, height, flushSaveNow],
  );

  const handleImportSketch = useCallback(
    (file: File) => {
      const formData = new FormData();
      formData.append("file", file);
      formData.append(
        "floorNumber",
        String(activeFloor?.floor.floorNumber ?? 0),
      );
      return runRoomImport({
        send: () =>
          fetch(`/api/inspections/${inspectionId}/sketches/import-from-image`, {
            method: "POST",
            body: formData,
          }),
        failureMessage: importSketchUserMessage,
      });
    },
    [inspectionId, activeFloor, runRoomImport],
  );

  // RA-8236: read the stored reference. A failure leaves the plan in place.
  const handleSuggestReferenceRooms = useCallback(async () => {
    if (!inspectionId || !underlayReference) return;
    try {
      await runRoomImport({
        send: () => requestReferenceRooms(inspectionId, underlayReference),
        failureMessage: referenceImportFailureMessage,
        emptyReferenceMessage:
          "No rooms found on page 1 of that plan. The plan is still on the canvas, so you can trace the rooms by hand.",
      });
    } catch (err) {
      toast.error(
        err instanceof Error ? err.message : "Couldn't read that plan.",
      );
    }
  }, [inspectionId, underlayReference, runRoomImport]);

  // ── Redraw as rooms (17/12/2026) ─────────────────────────
  // Every source becomes our own vector plan. The plan carries one label naming
  // its sources and their required credits; a source image stays as a hidden
  // reference (opacity 0), never as the plan.
  const markRedrawn = useCallback(
    async (floorNumber: number, source: RedrawSource, hideReference: boolean) => {
      const floor =
        floorsData.find((f) => f.floor.floorNumber === floorNumber) ??
        floorsData[activeIdx];
      const fc = floor?.canvasRef.current?.getFabricCanvas() as {
        add: (...objs: unknown[]) => void;
        remove: (...objs: unknown[]) => void;
        getObjects: () => { data?: { id?: string } }[];
        renderAll: () => void;
      } | null;
      if (!floor || !fc) return;
      const existing = fc.getObjects().find((o) => o.data?.id === REDRAW_LABEL_OBJECT_ID);
      const sources = addRedrawSource(readRedrawSources(existing?.data), source);
      if (existing) fc.remove(existing);
      const fabric = await import("fabric");
      const FabricText = (
        fabric as unknown as { IText: new (text: string, opts: object) => unknown }
      ).IText;
      fc.add(
        new FabricText(redrawLabelText(sources), {
          left: 16,
          top: 16,
          fontSize: 12,
          fill: "#64748b",
          selectable: true,
          evented: true,
          data: { id: REDRAW_LABEL_OBJECT_ID, type: "text", sources },
        }),
      );
      fc.renderAll();
      if (hideReference) {
        setFloorsData((prev) =>
          prev.map((fd) =>
            fd.floor.floorNumber === floor.floor.floorNumber && fd.backgroundUrl
              ? { ...fd, backgroundOpacity: HIDDEN_REFERENCE_OPACITY }
              : fd,
          ),
        );
      }
      scheduleSave();
    },
    [floorsData, activeIdx, scheduleSave],
  );

  // The outline becomes the external-wall polygon: one per floor, never a room.
  const handleAddOutline = useCallback(
    async (outline: StoredOutline) => {
      const fc = activeFloor?.canvasRef.current?.getFabricCanvas() as {
        add: (...objs: unknown[]) => void;
        remove: (...objs: unknown[]) => void;
        getObjects: () => { data?: { id?: string } }[];
        sendObjectToBack?: (o: unknown) => void;
        renderAll: () => void;
      } | null;
      if (!fc) {
        toast.error("Canvas not ready — try again in a moment.");
        return;
      }
      const pts = outlineToCanvasPoints(
        outline.outlineMetres,
        activeFloor?.scaleConfig?.pxPerMetre ?? DEFAULT_PX_PER_METRE,
        width,
        height,
      );
      if (pts.length < 3) {
        toast.error("That outline has too few corners to draw.");
        return;
      }
      for (const o of fc.getObjects().filter((x) => x.data?.id === OUTLINE_OBJECT_ID)) {
        fc.remove(o);
      }
      const fabric = await import("fabric");
      const FabricPolygon = (
        fabric as unknown as {
          Polygon: new (p: { x: number; y: number }[], opts: object) => unknown;
        }
      ).Polygon;
      const polygon = new FabricPolygon(pts, {
        fill: "transparent",
        stroke: "#94a3b8",
        strokeWidth: 6,
        strokeDashArray: [12, 6],
        selectable: true,
        evented: true,
        data: outlineObjectData(outline.label, outline.attribution),
      });
      fc.add(polygon);
      fc.sendObjectToBack?.(polygon);
      fc.renderAll();
      await markRedrawn(
        activeFloor?.floor.floorNumber ?? 0,
        {
          kind: "outline",
          providerName: OUTLINE_PROVIDER_NAMES[outline.source] ?? outline.source,
          attribution: outline.attribution,
        },
        false,
      );
      toast.success("Outline drawn as external walls. Confirm the walls on site.");
    },
    [activeFloor, width, height, markRedrawn],
  );

  // A homeowner's plan: set as the reference, read into rooms, then hidden.
  const handleUseClientPlan = useCallback(
    async (plan: UsedClientPlan, contentSha256: string) => {
      if (!inspectionId) return;
      const binding: UnderlayReferenceBinding = {
        referenceId: plan.referenceId,
        contentSha256,
        floorNumber: plan.floorNumber,
      };
      handleApplyBackground(plan.imageUrl, 0.35, binding);
      try {
        const placed = await runRoomImport({
          send: () => requestReferenceRooms(inspectionId, binding),
          failureMessage: referenceImportFailureMessage,
          emptyReferenceMessage:
            "No rooms found on that plan. It is on the canvas as a reference, so you can trace the rooms by hand.",
        });
        if (placed && placed > 0) {
          await markRedrawn(plan.floorNumber, { kind: "homeowner_plan" }, true);
        }
      } catch (err) {
        toast.error(err instanceof Error ? err.message : "Couldn't read that plan.");
      }
    },
    [inspectionId, handleApplyBackground, runRoomImport, markRedrawn],
  );

  // ── RA-7091: apply CapturedRoom JSON onto a floor canvas ─
  const applyCapturedRoomToFloor = useCallback(
    async (
      captured: import("@/lib/sketch/roomplan-to-fabric").CapturedRoom,
      floorNumber: number,
    ): Promise<number> => {
      const floor =
        floorsData.find((f) => f.floor.floorNumber === floorNumber) ??
        floorsData[activeIdx];
      const canvasHandle = floor?.canvasRef.current;
      const fc = canvasHandle?.getFabricCanvas() as {
        add: (...objs: unknown[]) => void;
        renderAll: () => void;
      } | null;
      if (!fc) {
        throw new Error("Canvas not ready for LiDAR ingest");
      }

      const { prepareRoomPlanSceneIngest } =
        await import("@/lib/sketch/ingest-roomplan");
      const scene = prepareRoomPlanSceneIngest(captured);
      if (!scene.rooms.length) {
        throw new Error("Scan produced no usable room geometry");
      }

      const fabric = await import("fabric");
      const FabricPolygon = (
        fabric as unknown as {
          Polygon: new (
            pts: { x: number; y: number }[],
            opts: object,
          ) => unknown;
        }
      ).Polygon;
      const FabricLine = (
        fabric as unknown as {
          Line: new (
            coords: [number, number, number, number],
            opts: object,
          ) => unknown;
        }
      ).Line;
      const FabricText = (
        fabric as unknown as {
          IText: new (text: string, opts: object) => unknown;
        }
      ).IText;

      for (const el of scene.rooms) {
        const polygon = new FabricPolygon(el.points, {
          fill: el.fill,
          stroke: el.stroke,
          strokeWidth: el.strokeWidth,
          strokeLineJoin: "miter",
          strokeMiterLimit: 10,
          strokeUniform: true,
          objectCaching: false,
          selectable: true,
          evented: true,
          data: el.data,
        });
        const label = new FabricText(el.label.text, {
          left: el.label.left,
          top: el.label.top,
          originX: "center",
          originY: "center",
          fontSize: 13,
          fill: el.stroke,
          selectable: true,
          evented: true,
          data: {
            id: `${el.data.id}-label`,
            type: "room-label",
            roomFor: el.data.id,
          },
        });
        fc.add(polygon, label);
      }

      for (const wall of scene.walls) {
        fc.add(
          new FabricLine([wall.x1, wall.y1, wall.x2, wall.y2], {
            stroke: wall.stroke,
            strokeWidth: wall.strokeWidth,
            selectable: true,
            evented: true,
            data: wall.data,
          }),
        );
      }

      for (const opening of scene.openings) {
        fc.add(
          new FabricLine([opening.x1, opening.y1, opening.x2, opening.y2], {
            stroke: opening.stroke,
            strokeWidth: opening.strokeWidth,
            selectable: true,
            evented: true,
            data: opening.data,
          }),
        );
      }

      fc.renderAll();
      canvasHandle?.saveState();
      scheduleSave();
      if (scene.rooms.length > 0) {
        await markRedrawn(floorNumber, { kind: "phone_scan" }, true);
      }
      return scene.rooms.length;
    },
    [floorsData, activeIdx, scheduleSave, markRedrawn],
  );

  // ── RA-8325: send LiDAR custody receipts that have not reached the server ─
  const syncRoomPlanReceipts = useCallback(async (forInspectionId: string) => {
    try {
      const { flushRoomPlanServerReceipts } =
        await import("@/lib/sketch/roomplan-custody-queue");
      const { rejected } = await flushRoomPlanServerReceipts(forInspectionId);
      if (rejected.length > 0) {
        toast.error(
          rejected.length === 1
            ? `A LiDAR scan was saved on this device but the server refused its custody record: ${rejected[0].message}`
            : `${rejected.length} LiDAR scans were saved on this device but the server refused their custody records: ${rejected[0].message}`,
        );
      }
    } catch {
      // Custody queue optional — ignore if IDB blocked.
    }
  }, []);

  // ── Auto floor plan: place a laid-out room list on the active floor ─
  const roomListSeed = useMemo(() => {
    if (!roomSeeds?.length) return { text: "", count: 0 };
    const text = roomListFromSeeds(roomSeeds);
    return { text, count: text ? text.split("\n").length : 0 };
  }, [roomSeeds]);

  const handleBuildFromRoomList = useCallback(
    async (layout: import("@/lib/sketch/auto-layout").AutoLayoutResult) => {
      const handle = activeFloor?.canvasRef.current;
      if (!handle?.placeAutoPlan) {
        toast.error("The canvas is still loading. Try again in a moment.");
        return;
      }
      const { autoPlanSpec } = await import("@/lib/sketch/auto-plan-canvas");
      const placed = handle.placeAutoPlan(autoPlanSpec(layout));
      if (placed.rooms === 0) {
        toast.error("No rooms could be placed. Check the sizes and try again.");
        return;
      }
      if (placed.viewport) setOverlayVpt(placed.viewport);
      handle.saveState();
      scheduleSave();
      setStartOverlayDismissed(true);
      setCreateCoachDismissed(true);
      editorModeUserSetRef.current = true;
      setEditorMode("advanced");
      writeEditorMode("advanced");
      setToolMode("select");
      const assumed = layout.heightsAssumed;
      toast.success(
        `${placed.rooms} room${placed.rooms === 1 ? "" : "s"} and ${placed.openings} door${placed.openings === 1 ? "" : "s"} or openings placed. Drag rooms to match the house.` +
          (assumed > 0 ? ` ${assumed} ceiling height${assumed === 1 ? " uses" : "s use"} the default.` : ""),
        { duration: 6000 },
      );
    },
    [activeFloor, scheduleSave],
  );

  // ── RA-7091: Scan room (LiDAR) via native RoomPlan ───────
  const handleScanRoom = useCallback(async () => {
    if (!inspectionId) {
      toast.error("Save the inspection before running a LiDAR scan");
      return;
    }
    const floorNumber = activeFloor?.floor.floorNumber ?? 0;

    setScanInFlight(true);
    setStartOverlayDismissed(true);
    setPlanReadyAck(false);
    try {
      const captured = await startRoomPlanCapture();

      // Custody FIRST — persist canonical JSON (+ sha256) before Fabric ingest
      // so a crash mid-ingest cannot lose the only copy of the scan.
      let custodyId: string | null = null;
      try {
        const { enqueueRoomPlanCapture } =
          await import("@/lib/sketch/roomplan-custody-queue");
        const entry = await enqueueRoomPlanCapture({
          inspectionId,
          floorNumber,
          capturedRoom: captured,
        });
        custodyId = entry.id;

        // Server custody receipt (hash of stored JSON bytes). Never blocks the
        // technician: if this send fails the entry stays `pending` in IDB and
        // is re-sent when the sketch loads or the browser comes back online
        // (RA-8325).
        void syncRoomPlanReceipts(inspectionId);
      } catch {
        // IDB unavailable — continue with in-memory ingest; do not block the tech.
      }

      try {
        const count = await applyCapturedRoomToFloor(captured, floorNumber);
        if (custodyId) {
          const { markRoomPlanCaptureIngested } =
            await import("@/lib/sketch/roomplan-custody-queue");
          await markRoomPlanCaptureIngested(custodyId);
        }
        toast.success(
          count === 1
            ? "LiDAR room added to floor plan"
            : `Added ${count} rooms from LiDAR scan`,
        );
      } catch (ingestErr) {
        if (custodyId) {
          const { markRoomPlanCaptureFailed } =
            await import("@/lib/sketch/roomplan-custody-queue");
          await markRoomPlanCaptureFailed(
            custodyId,
            ingestErr instanceof Error ? ingestErr.message : "ingest failed",
          );
        }
        throw ingestErr;
      }
    } catch (err) {
      const message = err instanceof Error ? err.message : "LiDAR scan failed";
      if (/cancel/i.test(message)) return;
      toast.error(message);
    } finally {
      setScanInFlight(false);
    }
  }, [inspectionId, activeFloor, applyCapturedRoomToFloor, syncRoomPlanReceipts]);

  // ── RA-8325: re-send LiDAR custody receipts on load and on reconnect ─
  useEffect(() => {
    if (!inspectionId || readonly) return;
    void syncRoomPlanReceipts(inspectionId);
    const onOnline = () => void syncRoomPlanReceipts(inspectionId);
    window.addEventListener("online", onOnline);
    return () => window.removeEventListener("online", onOnline);
  }, [inspectionId, readonly, syncRoomPlanReceipts]);

  // ── RA-7091: re-ingest pending offline RoomPlan captures ─
  useEffect(() => {
    if (!inspectionId || readonly || guided || captureMode) return;
    if (roomPlanRecoveryKeyRef.current === inspectionId) return;
    roomPlanRecoveryKeyRef.current = inspectionId;
    let cancelled = false;
    (async () => {
      try {
        const {
          listPendingRoomPlanCaptures,
          verifyRoomPlanCustodyIntegrity,
          markRoomPlanCaptureIngested,
          markRoomPlanCaptureFailed,
        } = await import("@/lib/sketch/roomplan-custody-queue");
        const pending = await listPendingRoomPlanCaptures(inspectionId);
        if (cancelled || !pending.length) return;

        // Wait briefly for Fabric canvas handles to bind after load.
        await new Promise((r) => setTimeout(r, 800));
        if (cancelled) return;

        let recovered = 0;
        for (const entry of pending) {
          const ok = await verifyRoomPlanCustodyIntegrity(entry.id);
          if (!ok) {
            await markRoomPlanCaptureFailed(
              entry.id,
              "custody hash mismatch — capture discarded",
            );
            continue;
          }
          try {
            await applyCapturedRoomToFloor(
              entry.capturedRoom,
              entry.floorNumber,
            );
            await markRoomPlanCaptureIngested(entry.id);
            recovered++;
          } catch (err) {
            await markRoomPlanCaptureFailed(
              entry.id,
              err instanceof Error ? err.message : "reingest failed",
            );
          }
        }
        if (!cancelled && recovered > 0) {
          toast.success(
            recovered === 1
              ? "Recovered 1 offline LiDAR scan onto the floor plan"
              : `Recovered ${recovered} offline LiDAR scans onto the floor plan`,
          );
        }
      } catch {
        // Custody queue optional — ignore if IDB blocked.
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [inspectionId, readonly, guided, captureMode, applyCapturedRoomToFloor]);

  // ── Tool mode change ────────────────────────────────────
  const handleToolChange = useCallback(
    (mode: ToolMode) => {
      const next = coerceToolForMode(mode, editorMode);
      setToolMode(next);
      setSelectedObj(null);
      // Any drawing / annotate tool dismisses the empty-canvas chooser.
      if (next !== "select" && next !== "pan") {
        setStartOverlayDismissed(true);
      }
    },
    [editorMode],
  );

  // ── Canvas get element (for scale modal) ───────────────
  const getCanvasEl = useCallback((): HTMLCanvasElement | null => {
    const fc = activeFloor?.canvasRef.current?.getFabricCanvas() as {
      lowerCanvasEl?: HTMLCanvasElement;
    } | null;
    return fc?.lowerCanvasEl ?? null;
  }, [activeFloor]);

  const floors = floorsData.map((fd) => fd.floor);

  if (inspectionId && !captureMode && (pendingInspectionRef.current !== inspectionId || loadedInspectionId !== inspectionId || !sketchesHydrated)) {
    return (
      <div
        className={cn(
          "flex items-center justify-center rounded-2xl border border-white/10 bg-brand-canvas p-6",
          hubEmbed ? "min-h-[760px]" : "min-h-[480px]",
          className,
        )}
      >
        {sketchLoadError ? (
          <div role="alert" className="text-center text-sm text-white/80">
            <p>Could not load this job’s floor plan. No empty plan has been opened.</p>
            <button type="button" onClick={() => setSketchLoadAttempt((attempt) => attempt + 1)} className="mt-3 rounded border border-white/30 px-3 py-2">Retry floor plan</button>
          </div>
        ) : (
          <p role="status" className="flex items-center gap-2 text-sm text-white/60"><Loader2 size={16} className="animate-spin" />Loading floor plan…</p>
        )}
      </div>
    );
  }

  return (
    <div
      className={cn(
        "relative flex flex-col bg-brand-canvas rounded-2xl overflow-hidden",
        "border border-white/10 shadow-xl ring-1 ring-black/5",
        hubEmbed
          ? "min-h-[780px] h-[clamp(700px,78vh,980px)]"
          : "h-[calc(100dvh-16rem)] min-h-[480px]",
        className,
      )}
    >
      <evidenceRemoveConfirm.Mount />
      {inspectionId && isDemoInspectionId(inspectionId) && (
        <div
          role="status"
          data-testid="demo-sketch-banner"
          className="flex-shrink-0 border-b border-sky-400/25 bg-sky-500/10 px-4 py-2 text-xs text-sky-100"
        >
          Demo job — floor plans save for this server session only (not in your
          job database).
        </div>
      )}
      {/* RA-8056 — a save refused because the floor changed elsewhere. */}
      {revisionConflictLabels.length > 0 && (
        <div
          role="alert"
          className="flex flex-wrap items-center gap-3 border-b border-amber-400/30 bg-amber-500/10 px-4 py-2 text-xs text-amber-100 flex-shrink-0"
        >
          <AlertTriangle size={14} className="shrink-0 text-amber-400" />
          <p className="min-w-0 flex-1">
            {revisionConflictLabels.join(", ")}{" "}
            {revisionConflictLabels.length === 1 ? "was" : "were"} changed on
            another device or tab after you opened it here. Nothing on the
            saved floor plan was removed. Saving is paused for{" "}
            {revisionConflictLabels.length === 1 ? "that floor" : "those floors"}
            .{" "}
            {revisionConflictKept
              ? "Your latest version is kept on this device under Sync failed, where you can export it. Reload to see the saved floor plan."
              : "Your latest version could not be stored on this device and is only on this screen. Keep this tab open until you have redone or recorded it; reloading will replace it with the saved floor plan."}
          </p>
          <button
            type="button"
            onClick={() => {
              void flushSaveNow().finally(() =>
                setSketchLoadAttempt((attempt) => attempt + 1),
              );
            }}
            className="rounded border border-amber-300/40 px-3 py-1 text-amber-50 hover:bg-amber-500/20"
          >
            Reload floor plan
          </button>
        </div>
      )}

      {/* RA-7968 — a save refused because the job is finished. */}
      {finishedJobNotice && (
        <div
          role="alert"
          className="flex flex-wrap items-center gap-3 border-b border-amber-400/30 bg-amber-500/10 px-4 py-2 text-xs text-amber-100 flex-shrink-0"
        >
          <AlertTriangle size={14} className="shrink-0 text-amber-400" />
          <p className="min-w-0 flex-1">
            {finishedJobNotice.message}{" "}
            {captureMode
              ? "Your drawing is still on this screen."
              : finishedJobNotice.kept
                ? "Your latest floor plan is kept on this device under Sync failed."
                : "Your latest floor plan is only on this screen. Keep this page open."}
          </p>
          <button
            type="button"
            onClick={() => {
              finishedJobFloorsRef.current.clear();
              void flushSaveNow();
            }}
            className="rounded border border-amber-300/40 px-3 py-1 text-amber-50 hover:bg-amber-500/20"
          >
            Try saving again
          </button>
        </div>
      )}

      {/* ── Top bar ────────────────────────────────────────── */}
      <div
        className={cn(
          "flex flex-col gap-2 sm:flex-row sm:items-center sm:justify-between px-4 bg-gradient-to-r from-brand-deep to-brand-navy border-b border-white/10 flex-shrink-0",
          hubEmbed ? "py-2" : "py-2.5",
        )}
      >
        <div className="flex items-center gap-3 min-w-0">
          <span className="text-[11px] font-semibold text-white/50 uppercase tracking-[0.2em] shrink-0">
            Floor plan
          </span>
          {activeFloor?.scaleConfig && (
            <span className="text-xs text-brand-harbour-300/80 truncate">
              {activeFloor.scaleConfig.description}
            </span>
          )}
        </div>
        <div className="flex flex-wrap items-center justify-end gap-1.5">
          {/* RA-6844 [A5]: grid + right-angle snap toggle */}
          {!readonly && (
            <button
              type="button"
              onClick={() => setSnapEnabled((v) => !v)}
              aria-pressed={snapEnabled}
              title={
                snapEnabled
                  ? "Snap on — walls square up and land on the grid"
                  : "Snap off — freeform drawing"
              }
              className={cn(
                "flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs transition-colors border",
                snapEnabled
                  ? "text-brand-harbour-200 border-brand-harbour-400 bg-brand-harbour-500/15"
                  : "text-white/50 border-white/10 hover:text-white hover:bg-white/5",
              )}
            >
              <Magnet size={13} />
              Snap
            </button>
          )}

          {/* RA-8372: investigation view toggle (read-only, derived) */}
          {!guided && (
            <button
              type="button"
              data-testid="sketch-view-mode-toggle"
              onClick={() =>
                setViewMode((m) => (m === "plan" ? "investigation" : "plan"))
              }
              aria-pressed={viewMode === "investigation"}
              title={
                viewMode === "investigation"
                  ? "Back to the room plan"
                  : "Show source, pathway and receptor evidence on the plan"
              }
              className={cn(
                "flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs transition-colors border",
                viewMode === "investigation"
                  ? "text-brand-harbour-200 border-brand-harbour-400 bg-brand-harbour-500/15"
                  : "text-white/50 border-white/10 hover:text-white hover:bg-white/5",
              )}
            >
              <ChromeScanLine size={13} />
              Investigation
            </button>
          )}

          {/* Scale calibration button */}
          {!readonly && (
            <button
              type="button"
              onClick={() => setShowScaleModal(true)}
              title="Calibrate scale"
              className="flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs text-white/50 hover:text-white hover:bg-white/5 transition-colors border border-white/10"
            >
              <Ruler size={13} />
              Scale
            </button>
          )}

          {/* Save indicator (with RA-1769 failed-entry surfacing) */}
          {!readonly && (
            <span
              role="status"
              aria-live="polite"
              className="relative text-xs text-white/30 min-w-[80px] text-right"
            >
              {failedEntries.length > 0 ? (
                <button
                  type="button"
                  onClick={() => setFailedPanelOpen((v) => !v)}
                  className="flex items-center gap-1 justify-end text-destructive hover:text-destructive cursor-pointer"
                  title="Click to view, retry, or export failed sketch saves"
                >
                  <AlertTriangle size={11} />
                  Sync failed: {failedEntries.length} stuck
                </button>
              ) : saving ? (
                <span className="flex items-center gap-1 justify-end">
                  <Loader2 size={11} className="animate-spin" /> Saving…
                </span>
              ) : captureSaveFailed ? (
                <button
                  type="button"
                  role="alert"
                  onClick={() => void flushSaveNow()}
                  className="flex items-center gap-1 justify-end text-destructive hover:text-destructive/90 cursor-pointer"
                  title="Tap to retry saving your last change"
                >
                  <AlertTriangle size={11} /> Not saved — tap to retry
                </button>
              ) : offlinePending > 0 ? (
                <span
                  className="flex items-center gap-1 justify-end text-amber-400"
                  title="Saved locally — will sync when reconnected"
                >
                  <Save size={11} /> On device — syncs when online (
                  {offlinePending})
                </span>
              ) : savedAt ? (
                <span className="flex items-center gap-1 justify-end text-success">
                  <Check size={11} />
                  Saved{" "}
                  {savedAt.toLocaleTimeString("en-AU", {
                    hour: "2-digit",
                    minute: "2-digit",
                  })}
                </span>
              ) : null}

              {/* RA-1769 — recovery panel for failed sketch saves */}
              {failedPanelOpen && failedEntries.length > 0 && (
                <div
                  role="dialog"
                  aria-label="Failed sketch saves"
                  aria-live="off"
                  className="absolute right-0 top-full mt-2 w-[360px] z-50 rounded-lg border border-rose-500/40 bg-slate-900 shadow-xl p-3 text-left"
                >
                  <div className="flex items-center justify-between mb-2">
                    <span className="text-xs font-semibold text-destructive flex items-center gap-1.5">
                      <AlertTriangle size={12} />
                      {failedEntries.length} stuck save
                      {failedEntries.length === 1 ? "" : "s"}
                    </span>
                    <button
                      type="button"
                      onClick={() => setFailedPanelOpen(false)}
                      className="text-white/50 hover:text-white"
                      aria-label="Close"
                    >
                      <X size={14} />
                    </button>
                  </div>
                  <p className="text-[11px] text-white/50 mb-2 leading-snug">
                    These saves are not on the job. Retry them, export the
                    payload to a file as backup, or discard if no longer needed.
                  </p>
                  <ul className="space-y-2 max-h-[260px] overflow-y-auto">
                    {failedEntries.map((entry) => {
                      const payload =
                        entry.payload as Partial<SketchSavePayload> | null;
                      const floorLabel =
                        payload?.floorLabel ??
                        `Floor ${payload?.floorNumber ?? "?"}`;
                      const lastAttempt = entry.lastAttemptAt
                        ? new Date(entry.lastAttemptAt).toLocaleString(
                            "en-AU",
                            {
                              hour: "2-digit",
                              minute: "2-digit",
                              day: "2-digit",
                              month: "short",
                            },
                          )
                        : "never";
                      return (
                        <li
                          key={entry.id}
                          className="rounded border border-white/10 bg-slate-800/50 p-2"
                        >
                          <div className="flex items-baseline justify-between gap-2 mb-1">
                            <span className="text-xs text-white/80">
                              {floorLabel}
                            </span>
                            <span className="text-[10px] text-white/40">
                              last try: {lastAttempt}
                            </span>
                          </div>
                          {isParkedByFinishedJob(entry) && (
                            <p className="mb-1 text-[11px] text-amber-300">
                              This job is finished. Retry once it is reopened.
                            </p>
                          )}
                          <div className="flex items-center gap-1.5">
                            <button
                              type="button"
                              onClick={() => handleRetryFailed(entry.id)}
                              className="flex items-center gap-1 px-2 py-1 text-[11px] rounded bg-blue-500/20 text-blue-300 hover:bg-blue-500/30"
                            >
                              <RefreshCw size={10} /> Retry
                            </button>
                            <button
                              type="button"
                              onClick={() => handleExportFailed(entry)}
                              className="flex items-center gap-1 px-2 py-1 text-[11px] rounded bg-slate-700 text-white/80 hover:bg-slate-600"
                            >
                              <Download size={10} /> Export
                            </button>
                            <button
                              type="button"
                              onClick={() => handleDiscardFailed(entry.id)}
                              className="flex items-center gap-1 px-2 py-1 text-[11px] rounded bg-rose-500/20 text-rose-300 hover:bg-rose-500/30"
                            >
                              <Trash2 size={10} /> Discard
                            </button>
                          </div>
                        </li>
                      );
                    })}
                  </ul>
                </div>
              )}
            </span>
          )}

          {/* Mark sketch complete — honest local status (not Cotality sync). */}
          {!readonly && !guided && (
            <button
              type="button"
              onClick={() => {
                setFloorsData((prev) =>
                  prev.map((fd, i) =>
                    i === activeIdx
                      ? { ...fd, fieldComplete: !fd.fieldComplete }
                      : fd,
                  ),
                );
                const next = !activeFloor?.fieldComplete;
                toast.success(
                  next
                    ? "Sketch marked complete — still editable; auto-save will persist"
                    : "Sketch unmarked — back to in-progress",
                );
                scheduleSave();
              }}
              aria-pressed={activeFloor?.fieldComplete === true}
              title="Mark this floor's sketch complete for the field job (local status only — not carrier sync)"
              className={cn(
                "flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs transition-colors border",
                activeFloor?.fieldComplete
                  ? "text-emerald-100 border-emerald-400/50 bg-emerald-500/20"
                  : "text-white/50 border-white/10 hover:text-white hover:bg-white/5",
              )}
            >
              <CircleCheck size={13} />
              {activeFloor?.fieldComplete ? "Complete" : "Mark complete"}
            </button>
          )}

          {/* PDF / PNG export */}
          {!guided && inspectionId && (
            <>
              <button
                type="button"
                onClick={handleExportFloorPng}
                className="flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs bg-brand-navy text-white/70 hover:text-white border border-white/10 hover:border-white/20 transition-colors"
              >
                <Download size={12} />
                PNG
              </button>
              <button
                type="button"
                onClick={handleExportPdf}
                disabled={exportingPdf}
                className="flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs bg-brand-navy text-white/70 hover:text-white border border-white/10 hover:border-white/20 transition-colors disabled:opacity-40"
              >
                {exportingPdf ? (
                  <Loader2 size={12} className="animate-spin" />
                ) : (
                  <FileDown size={12} />
                )}
                PDF
              </button>
            </>
          )}
        </div>
      </div>

      {pinIsSomeoneElses && <DraftAuthorNotice />}
      {pendingPinPhoto && (
        <div role="alert" className="flex flex-wrap items-center gap-2 border-b border-amber-500/40 bg-amber-500/10 px-4 py-2 text-xs text-white/80">
          <span className="flex-1">{pendingPinPhoto.error ?? "Photo attachment and floor pin are not both verified."} Keep this page open or save an original copy.</span>
          <button type="button" disabled={evidenceUploading} onClick={() => void placePendingPinPhoto(pendingPinPhoto)} className="rounded border px-2 py-1 disabled:opacity-50">Retry photo pin</button>
          <button type="button" onClick={savePendingPinPhotoCopy} className="rounded border px-2 py-1">Save original copy</button>
          <button type="button" disabled={evidenceUploading || pinIsSomeoneElses} onClick={discardPendingPinPhoto} className="rounded border border-red-500 px-2 py-1 disabled:opacity-50">Clear pending selection</button>
        </div>
      )}
      {pendingExistingPin && (
        <div role="alert" className="flex flex-wrap items-center gap-2 border-b border-amber-500/40 bg-amber-500/10 px-4 py-2 text-xs text-white/80">
          <span className="flex-1">{pendingExistingPin.error ?? "Existing photo pin is not yet verified."} The photo remains on this job. Check this floor before placing it again.</span>
          <button type="button" disabled={evidenceUploading} onClick={() => void placePendingExistingPin(pendingExistingPin)} className="rounded border px-2 py-1 disabled:opacity-50">Retry existing photo pin</button>
          <button type="button" disabled={evidenceUploading || pinIsSomeoneElses} onClick={discardPendingExistingPin} className="rounded border border-red-500 px-2 py-1 disabled:opacity-50">Clear pending pin</button>
        </div>
      )}

      {/* ── Floor tabs ─────────────────────────────────────── */}
      <SketchFloorTabs
        floors={floors}
        activeFloorIdx={activeIdx}
        onBeforeSwitch={handleBeforeSwitch}
        onSwitch={setActiveIdx}
        onAdd={handleAddFloor}
        onRemove={handleRemoveFloor}
        readonly={readonly}
        className="shrink-0"
      />

      {/* ── Workbench: canvas + properties + dock (horizontal flow) ── */}
      <div className="flex flex-1 min-h-0 flex-col">
      <div
        className={cn(
          "flex flex-1 min-w-0",
          hubEmbed ? "min-h-[700px]" : "min-h-[300px]",
        )}
      >
        <div
          ref={canvasHostRef}
          className={cn(
            "relative flex-1 min-w-0 overflow-hidden bg-[#0a0f12]",
            hubEmbed ? "min-h-[700px]" : "min-h-[300px]",
          )}
          data-testid="sketch-canvas-host"
          data-fabric-ready={fabricReady ? "true" : "false"}
        >
        {!readonly && !guided && (
          <SketchPlanLifecycleBanner
            phase={
              planPhase === "empty" ||
              (planPhase === "plan_ready" && planReadyBannerDismissed)
                ? "empty"
                : planPhase
            }
            variant="floating"
            onConfirmPlan={() => {
              if (hasUnconfirmedRooms) {
                focusFirstUnconfirmedRoom();
                return;
              }
              setPlanReadyAck(true);
              setPlanReadyBannerDismissed(false);
              toast.success("Plan marked ready — annotate in Quick edit");
            }}
            onDismissPlanReady={() => setPlanReadyBannerDismissed(true)}
            onOpenAdvanced={() => {
              setPlanReadyBannerDismissed(true);
              handleEditorModeChange("advanced");
            }}
          />
        )}
        {!sketchesHydrated && (
          <div className="absolute inset-0 flex items-center justify-center text-white/40 text-sm gap-2">
            <Loader2 size={16} className="animate-spin" />
            Loading floor plan…
          </div>
        )}
        {sketchesHydrated &&
          floorsData.map((fd, idx) => (
            <div
              key={fd.clientKey}
              data-floor-id={fd.floor.id}
              className={cn(
                "absolute inset-0",
                idx === activeIdx ? "block" : "hidden",
              )}
            >
              <SketchCanvas
                ref={fd.canvasRef}
                width={viewport.width}
                height={viewport.height}
                toolMode={toolMode}
                damageKind={damageKind}
                equipmentKind={equipmentKind}
                roomTemplateKind={roomTemplateKind}
                roomTemplateRotateQuarters={roomTemplateRotateQuarters}
                roomTemplateFlipH={roomTemplateFlipH}
                roomTemplateFlipV={roomTemplateFlipV}
                pxPerMetre={fd.scaleConfig?.pxPerMetre}
                snapEnabled={snapEnabled}
                backgroundImageUrl={fd.backgroundUrl}
                backgroundImageOpacity={fd.backgroundOpacity}
                backgroundImageScale={fd.backgroundScale}
                backgroundImageOffsetX={fd.backgroundOffsetX}
                backgroundImageOffsetY={fd.backgroundOffsetY}
                backgroundImageLockAspect={fd.backgroundLockAspect}
                initialData={fd.pendingSketchData ?? null}
                // RA-7656: the canvas reports every room a user action takes
                // off it (delete, clear, undo, redo); loads never report.
                onRoomsRemoved={() => markUserRemovedRooms(fd.clientKey)}
                readonly={readonly || revisionConflictKeys.includes(fd.clientKey)}
                onReady={(canvas) => handleCanvasReady(fd.floor.id, canvas)}
                onModified={() => {
                  setStartOverlayDismissed(true);
                  scheduleSave();
                  const c = fd.canvasRef.current;
                  if (c)
                    setHistoryState({ canUndo: c.canUndo, canRedo: c.canRedo });

                  // RA-7091: record geometry corrections on RoomPlan rooms.
                  const sel = selectedObjRef.current;
                  if (
                    !sel ||
                    sel.captureAdapter !== "roomplan" ||
                    sel.type !== "room"
                  ) {
                    return;
                  }
                  const fc = c?.getFabricCanvas() as {
                    getObjects: () => unknown[];
                    renderAll: () => void;
                  } | null;
                  if (!fc) return;
                  const obj = fc.getObjects().find((o) => {
                    const d = (o as { data?: { id?: string } }).data;
                    return d?.id === sel.id;
                  }) as
                    | {
                        data?: Record<string, unknown>;
                        points?: { x: number; y: number }[];
                      }
                    | undefined;
                  if (!obj?.data) return;
                  const pts =
                    polygonAbsolutePoints(obj) ??
                    (Array.isArray(obj.points) ? obj.points : null);
                  if (!pts || pts.length < 3) return;
                  const pxPerM = fd.scaleConfig?.pxPerMetre ?? PX_PER_METRE;
                  const areaM2 =
                    Math.round((shoelaceArea(pts) / (pxPerM * pxPerM)) * 100) /
                    100;
                  const audited = applyRoomModifiedGeometry(obj.data, {
                    points: pts,
                    areaM2,
                  });
                  if (!audited) return;
                  obj.data = { ...audited, areaSource: GEOMETRY_AREA_SOURCE };
                  const hist = obj.data.correctionHistory as
                    | unknown[]
                    | undefined;
                  setSelectedObj((prev) =>
                    prev && prev.id === sel.id
                      ? {
                          ...prev,
                          correctionCount: Array.isArray(hist)
                            ? hist.length
                            : prev.correctionCount,
                        }
                      : prev,
                  );
                }}
                onSelect={setSelectedObj}
                onViewportChange={
                  idx === activeIdx ? handleViewportChange : undefined
                }
                className="w-full h-full"
              />

              {/* Moisture pin overlay */}
              <SketchMoistureLayer
                pins={fd.moisturePins}
                onChange={handleMoisturePinsChange}
                overlayViewport={overlayVpt}
                active={toolMode === "moisture" && idx === activeIdx}
                width={viewport.width}
                height={viewport.height}
                clipRoomPoints={
                  idx === activeIdx
                    ? (roomMoistureSession?.points ?? null)
                    : null
                }
                clipRoomId={
                  idx === activeIdx
                    ? (roomMoistureSession?.roomId ?? null)
                    : null
                }
              />

              {!guided && (
                <SketchDamageMarkerLayer
                  markers={fd.damageMarkers}
                  onChange={handleDamageMarkersChange}
                  overlayViewport={overlayVpt}
                  active={
                    toolMode === "marker" &&
                    idx === activeIdx &&
                    !readonly &&
                    !revisionConflictKeys.includes(fd.clientKey)
                  }
                  selectedType={markerType}
                  selectedSeverity={markerSeverity}
                  resolveRoomLabel={resolveDamageMarkerRoom}
                  width={viewport.width}
                  height={viewport.height}
                />
              )}

              {/* Evidence pins on plan (P0) */}
              {!guided && (
                <SketchEvidenceLayer
                  pins={fd.evidencePins}
                  active={
                    toolMode === "photo" &&
                    idx === activeIdx &&
                    !readonly &&
                    !revisionConflictKeys.includes(fd.clientKey)
                  }
                  overlayViewport={overlayVpt}
                  width={viewport.width}
                  height={viewport.height}
                  uploading={evidenceUploading && idx === activeIdx}
                  existingPhotos={existingEvidencePhotos}
                  onPlace={handleEvidencePlace}
                  onPlaceExisting={handleExistingEvidencePlace}
                  onMove={handleEvidenceMove}
                  onRemove={handleEvidenceRemove}
                />
              )}

              {idx === activeIdx && investigationOverlay && (
                <SketchInvestigationLayer
                  overlay={investigationOverlay}
                  overlayViewport={overlayVpt}
                />
              )}

              {idx === activeIdx && (
                <SketchRoomMoistureCrop
                  active={Boolean(roomMoistureSession)}
                  crop={roomMoistureSession?.crop ?? null}
                  roomLabel={roomMoistureSession?.label}
                  onExit={handleExitRoomMoisture}
                />
              )}

              {/* RA-8197: saving is paused on this floor, so an edit here
                  would be neither saved nor queued. Block input until the
                  plan is reloaded. */}
              {revisionConflictKeys.includes(fd.clientKey) && (
                <div
                  data-testid="floor-paused-shield"
                  title="Saving is paused for this floor. Reload the floor plan to keep editing."
                  className="absolute inset-0 z-30 cursor-not-allowed"
                />
              )}
            </div>
          ))}

        {/* Scan / blank / moisture empty-state chooser (P0 happy path). */}
        {!readonly && !guided && sketchesHydrated && (
          <SketchStartOverlay
            visible={
              planPhase === "empty" &&
              !startOverlayDismissed &&
              !activeFloor?.backgroundUrl &&
              (activeFloor?.moisturePins.length ?? 0) === 0 &&
              (activeFloor?.evidencePins.length ?? 0) === 0 &&
              (activeFloor?.damageMarkers.length ?? 0) === 0 &&
              isEmptySketchData(
                activeFloor?.sketchSnapshot ?? activeFloor?.pendingSketchData,
              )
            }
            canScan={Boolean(inspectionId && hasNativeRoomPlan && !captureMode)}
            onScan={
              inspectionId && hasNativeRoomPlan
                ? () => {
                    setStartOverlayDismissed(true);
                    void handleScanRoom();
                  }
                : undefined
            }
            onStartBlank={() => {
              setStartOverlayDismissed(true);
              setCreateCoachDismissed(false);
              editorModeUserSetRef.current = true;
              setEditorMode("advanced");
              writeEditorMode("advanced");
              setToolMode("room");
            }}
            onApplyUnderlay={(url, opacity, reference) => {
              handleApplyBackground(url, opacity, reference);
              setStartOverlayDismissed(true);
              setCreateCoachDismissed(true);
              editorModeUserSetRef.current = true;
              setEditorMode("advanced");
              writeEditorMode("advanced");
              setToolMode("room");
              toast.success("Plan placed — tap to trace the first room");
            }}
            inspectionId={inspectionId}
            floorNumber={activeFloor?.floor.floorNumber ?? 0}
            onBuildFromRoomList={
              guided ? undefined : (layout) => handleBuildFromRoomList(layout)
            }
            roomListSeed={roomListSeed.text}
            roomListSeedCount={roomListSeed.count}
            onImportUnderlay={() => {
              setStartOverlayDismissed(true);
              underlayPanelRef.current?.scrollIntoView({
                behavior: "smooth",
                block: "nearest",
              });
              underlayOpenUploadRef.current?.();
              toast("Choose an underlay image, then confirm rooms", {
                duration: 4000,
              });
            }}
            onPlaceMoisture={() => {
              setStartOverlayDismissed(true);
              editorModeUserSetRef.current = true;
              setEditorMode("advanced");
              writeEditorMode("advanced");
              setToolMode("moisture");
              toast("Moisture pins work before geometry is final", {
                duration: 3500,
              });
            }}
          />
        )}

        {!readonly && !guided && sketchesHydrated && (
          <SketchCreateCoach
            visible={
              startOverlayDismissed &&
              !createCoachDismissed &&
              toolMode === "room" &&
              !activeFloor?.backgroundUrl &&
              (activeFloor?.moisturePins.length ?? 0) === 0 &&
              isEmptySketchData(
                activeFloor?.sketchSnapshot ?? activeFloor?.pendingSketchData,
              )
            }
            templateKind={roomTemplateKind}
            onTemplateKindChange={setRoomTemplateKind}
            onDismiss={() => setCreateCoachDismissed(true)}
          />
        )}
      </div>

        {/* Selection panel — sibling of the canvas, not stacked on it */}
        <SketchSelectionPanel
          className="w-60 shrink-0 self-stretch max-h-none rounded-none border-y-0 border-r-0 border-l border-white/10"
          selected={selectedObj}
          guided={guided}
          materials={materials}
          country={country}
          inspectionId={inspectionId}
          propertyYearBuilt={effectivePropertyYearBuilt}
          aiRaisedAcm={jobHasAiRaisedAcm(existingEvidencePhotos)}
          onCountryChange={(c) => {
            setCountry(c);
            scheduleSave();
          }}
          onMapRoomMoisture={
            !readonly && !guided ? handleMapRoomMoisture : undefined
          }
          onCauseChange={(id, cause) => {
            const fc = activeFloor?.canvasRef.current?.getFabricCanvas() as {
              getObjects: () => unknown[];
              renderAll: () => void;
            } | null;
            if (!fc) return;
            const obj = fc
              .getObjects()
              .find(
                (o) =>
                  (
                    (o as Record<string, unknown>).data as
                      | Record<string, unknown>
                      | undefined
                  )?.id === id,
              ) as Record<string, unknown> | undefined;
            if (obj?.data) (obj.data as Record<string, unknown>).cause = cause;
            fc.renderAll();
            setSelectedObj((prev) =>
              prev && prev.id === id ? { ...prev, cause } : prev,
            );
            scheduleSave();
          }}
          onWaterCategoryChange={(id, category) => {
            const fc = activeFloor?.canvasRef.current?.getFabricCanvas() as {
              getObjects: () => unknown[];
              renderAll: () => void;
            } | null;
            if (!fc) return;
            const obj = fc
              .getObjects()
              .find(
                (o) =>
                  (
                    (o as Record<string, unknown>).data as
                      | Record<string, unknown>
                      | undefined
                  )?.id === id,
              ) as Record<string, unknown> | undefined;
            if (obj?.data) {
              const data = obj.data as Record<string, unknown>;
              data.waterCategory = category;
              clearDetailsLostFromRoomData(data);
            }
            fc.renderAll();
            setSelectedObj((prev) =>
              prev && prev.id === id
                ? { ...prev, waterCategory: category, detailsLost: undefined }
                : prev,
            );
            commitRoomPanelEdit(fc, obj, scheduleSave);
          }}
          onMaterialChange={(id, slug) => {
            const fc = activeFloor?.canvasRef.current?.getFabricCanvas() as {
              getObjects: () => unknown[];
              renderAll: () => void;
            } | null;
            if (!fc) return;
            const obj = fc
              .getObjects()
              .find(
                (o) =>
                  (
                    (o as Record<string, unknown>).data as
                      | Record<string, unknown>
                      | undefined
                  )?.id === id,
              ) as Record<string, unknown> | undefined;
            if (obj?.data) {
              const data = obj.data as Record<string, unknown>;
              data.material = slug;
              clearDetailsLostFromRoomData(data);
            }
            fc.renderAll();
            setSelectedObj((prev) =>
              prev && prev.id === id
                ? { ...prev, materialSlug: slug, detailsLost: undefined }
                : prev,
            );
            commitRoomPanelEdit(fc, obj, scheduleSave);
          }}
          onVoiceAcmRaised={(id) => {
            const fc = activeFloor?.canvasRef.current?.getFabricCanvas() as {
              getObjects: () => unknown[];
              renderAll: () => void;
              fire?: (ev: string, opt: object) => void;
            } | null;
            if (!fc) return;
            const obj = fc
              .getObjects()
              .find(
                (o) =>
                  (
                    (o as Record<string, unknown>).data as
                      | Record<string, unknown>
                      | undefined
                  )?.id === id,
              ) as Record<string, unknown> | undefined;
            if (obj?.data) {
              const data = obj.data as Record<string, unknown>;
              // Raise-only. A later voice accept must not write this false.
              // object:modified records the raise in undo history, the same
              // way any other object edit is snapshotted.
              if (data.voiceRaisedAcm !== true) {
                data.voiceRaisedAcm = true;
                fc.fire?.("object:modified", { target: obj });
              }
            }
            fc.renderAll();
            setSelectedObj((prev) =>
              prev && prev.id === id
                ? { ...prev, voiceRaisedAcm: true }
                : prev,
            );
            scheduleSave();
          }}
          onConfirmProvenance={(id, measurement) => {
            const fc = activeFloor?.canvasRef.current?.getFabricCanvas() as {
              getObjects: () => unknown[];
              renderAll: () => void;
            } | null;
            if (!fc) return;
            const obj = fc
              .getObjects()
              .find(
                (o) =>
                  (
                    (o as Record<string, unknown>).data as
                      | Record<string, unknown>
                      | undefined
                  )?.id === id,
              ) as Record<string, unknown> | undefined;
            if (!obj?.data) return;
            const data = obj.data as Record<string, unknown>;
            if (data.captureAdapter === "roomplan") {
              obj.data = confirmRoomPlanMeasurement(data);
              fc.renderAll();
              const hist = (obj.data as { correctionHistory?: unknown[] })
                .correctionHistory;
              setSelectedObj((prev) =>
                prev && prev.id === id
                  ? {
                      ...prev,
                      provenance: "operator_measured",
                      captureAdapter: "roomplan",
                      correctionCount: Array.isArray(hist)
                        ? hist.length
                        : prev.correctionCount,
                    }
                  : prev,
              );
              scheduleSave();
              return;
            }
            const homeownerUnderlay =
              data.provenance === "underlay_reference" &&
              data.captureAdapter === "homeowner";
            if (data.provenance === "ai_suggested" || homeownerUnderlay) {
              // RA-8233: AI / homeowner sizes are not a measurement. The panel
              // only offers Confirm once the technician has entered one; the
              // server records it and decides billing.
              if (!measurement) return;
              obj.data = confirmAiSuggestedMeasurement(data, {
                note: homeownerUnderlay
                  ? "Technician measured the homeowner-drawn room on site and confirmed"
                  : "Technician measured the room on site and confirmed",
              });
              // RA-8237: the area sent for billing is the drawing at this
              // floor's scale, never a cached figure from import.
              obj.data = {
                ...(obj.data as Record<string, unknown>),
                ...confirmRoomAreaFields(
                  obj,
                  activeFloor?.scaleConfig?.pxPerMetre ?? DEFAULT_PX_PER_METRE,
                ),
              };
              pendingRoomMeasurementsRef.current.set(id, {
                fabricObjectId: id,
                ...measurement,
              });
              pendingMeasurementShapeRef.current.set(
                id,
                roomShapeSnapshot(obj, activeFloor?.scaleConfig?.pxPerMetre),
              );
              confirmedFabricObjectIdsRef.current.add(id);
              fc.renderAll();
              const hist = (obj.data as { correctionHistory?: unknown[] })
                .correctionHistory;
              setSelectedObj((prev) =>
                prev && prev.id === id
                  ? {
                      ...prev,
                      provenance: "operator_measured",
                      captureAdapter:
                        prev.captureAdapter === "cloud_ai"
                          ? "cloud_ai"
                          : prev.captureAdapter,
                      correctionCount: Array.isArray(hist)
                        ? hist.length
                        : prev.correctionCount,
                    }
                  : prev,
              );
              scheduleSave();
              return;
            }
            data.provenance = "operator_measured";
            fc.renderAll();
            setSelectedObj((prev) =>
              prev && prev.id === id
                ? { ...prev, provenance: "operator_measured" }
                : prev,
            );
            scheduleSave();
          }}
          onExcludeRoomPlan={(id) => {
            const fc = activeFloor?.canvasRef.current?.getFabricCanvas() as {
              getObjects: () => unknown[];
              renderAll: () => void;
            } | null;
            if (!fc) return;
            const obj = fc
              .getObjects()
              .find(
                (o) =>
                  (
                    (o as Record<string, unknown>).data as
                      | Record<string, unknown>
                      | undefined
                  )?.id === id,
              ) as Record<string, unknown> | undefined;
            if (!obj?.data) return;
            const data = obj.data as Record<string, unknown>;
            if (data.captureAdapter !== "roomplan") return;
            obj.data = recordRoomPlanExclude(data);
            fc.renderAll();
            const hist = (obj.data as { correctionHistory?: unknown[] })
              .correctionHistory;
            setSelectedObj((prev) =>
              prev && prev.id === id
                ? {
                    ...prev,
                    provenance: "underlay_reference",
                    correctionCount: Array.isArray(hist)
                      ? hist.length
                      : prev.correctionCount,
                  }
                : prev,
            );
            scheduleSave();
          }}
          onRecordWhsPathway={(id, note) => {
            const fc = activeFloor?.canvasRef.current?.getFabricCanvas() as {
              getObjects: () => unknown[];
              renderAll: () => void;
            } | null;
            if (!fc) return;
            const obj = fc
              .getObjects()
              .find(
                (o) =>
                  (
                    (o as Record<string, unknown>).data as
                      | Record<string, unknown>
                      | undefined
                  )?.id === id,
              ) as Record<string, unknown> | undefined;
            if (obj?.data)
              (obj.data as Record<string, unknown>).whsPathwayNote = note;
            fc.renderAll();
            setSelectedObj((prev) =>
              prev && prev.id === id ? { ...prev, whsPathwayNote: note } : prev,
            );
            scheduleSave();
          }}
          onDeselect={() => setSelectedObj(null)}
          onDelete={(id) => {
            // Remove object from Fabric canvas by matching custom data id
            const fc = activeFloor?.canvasRef.current?.getFabricCanvas() as {
              getObjects: () => unknown[];
              remove: (...o: unknown[]) => void;
              renderAll: () => void;
            } | null;
            if (!fc) return;
            const obj = fc
              .getObjects()
              .find(
                (o) =>
                  (
                    (o as Record<string, unknown>).data as
                      | Record<string, unknown>
                      | undefined
                  )?.id === id,
              );
            if (obj) {
              // RA-7656: removing a room reaches the canvas's onRoomsRemoved.
              fc.remove(obj);
              fc.renderAll();
            }
            setSelectedObj(null);
            scheduleSave();
          }}
          onLabelChange={(id, label) => {
            const fc = activeFloor?.canvasRef.current?.getFabricCanvas() as {
              getObjects: () => unknown[];
              renderAll: () => void;
            } | null;
            if (!fc) return;
            const obj = fc
              .getObjects()
              .find(
                (o) =>
                  (
                    (o as Record<string, unknown>).data as
                      | Record<string, unknown>
                      | undefined
                  )?.id === id,
              ) as Record<string, unknown> | undefined;
            if (!obj?.data) return;
            const raw = obj.data as Record<string, unknown>;
            if (raw.captureAdapter === "roomplan") {
              obj.data = recordRoomPlanLabelCorrection(raw, label);
            } else {
              raw.label = label;
            }
            clearDetailsLostFromRoomData(obj.data as Record<string, unknown>);
            // RA-6843 [A4]: a measured room owns a linked "room-label" caption —
            // rebuild it as "Name · 14.1 m²" so the rename reaches the canvas.
            const objData = obj.data as Record<string, unknown>;
            if (objData?.type === "room") {
              const roomLabel = fc
                .getObjects()
                .find(
                  (o) =>
                    (
                      (o as Record<string, unknown>).data as
                        | Record<string, unknown>
                        | undefined
                    )?.type === "room-label" &&
                    (
                      (o as Record<string, unknown>).data as
                        | Record<string, unknown>
                        | undefined
                    )?.roomFor === id,
                ) as { set: (o: object) => void } | undefined;
              roomLabel?.set({
                text: formatRoomLabel(label, (objData.areaM2 as number) ?? 0),
              });
            }
            fc.renderAll();
            const hist = objData.correctionHistory;
            setSelectedObj((prev) =>
              prev && prev.id === id
                ? {
                    ...prev,
                    label,
                    detailsLost: undefined,
                    correctionCount: Array.isArray(hist)
                      ? hist.length
                      : prev.correctionCount,
                  }
                : prev,
            );
            commitRoomPanelEdit(fc, obj, scheduleSave);
          }}
          onDimLockChange={(id, locked) => {
            const fc = activeFloor?.canvasRef.current?.getFabricCanvas() as {
              getObjects: () => unknown[];
              renderAll: () => void;
            } | null;
            if (!fc) return;
            const obj = fc.getObjects().find((o) => {
              const d = (o as { data?: { id?: string } }).data;
              return d?.id === id;
            }) as
              | {
                  data?: Record<string, unknown>;
                  lockScalingX?: boolean;
                  lockScalingY?: boolean;
                  set?: (o: object) => void;
                }
              | undefined;
            if (!obj?.data) return;
            obj.data.dimLocked = locked;
            obj.lockScalingX = locked;
            obj.lockScalingY = locked;
            obj.set?.({ lockScalingX: locked, lockScalingY: locked });
            fc.renderAll();
            setSelectedObj((prev) =>
              prev && prev.id === id ? { ...prev, dimLocked: locked } : prev,
            );
            scheduleSave();
            toast.success(
              locked
                ? "Dimension locked — typed size will stick"
                : "Dimension unlocked",
            );
          }}
          onWallThicknessChange={(id, metres) => {
            const canvasApi = activeFloor?.canvasRef.current;
            const fc = canvasApi?.getFabricCanvas() as {
              getObjects: () => unknown[];
              renderAll: () => void;
            } | null;
            if (!fc) return;
            const obj = fc.getObjects().find((o) => {
              const d = (o as { data?: { id?: string } }).data;
              return d?.id === id;
            }) as
              | {
                  data?: Record<string, unknown>;
                  set?: (o: object) => void;
                }
              | undefined;
            if (!obj?.data) return;
            const clamped = clampWallThicknessM(metres);
            obj.data.wallThicknessM = clamped;
            const ppm =
              activeFloor?.scaleConfig?.pxPerMetre ?? DEFAULT_PX_PER_METRE;
            obj.set?.({ strokeWidth: wallThicknessPx(clamped, ppm) });
            canvasApi?.refreshWallBands?.();
            fc.renderAll();
            setSelectedObj((prev) =>
              prev && prev.id === id
                ? { ...prev, wallThicknessM: clamped }
                : prev,
            );
            scheduleSave();
            toast.success(`Wall thickness set to ${clamped.toFixed(2)} m`);
          }}
          onCeilingHeightChange={(id, metres) => {
            const fc = activeFloor?.canvasRef.current?.getFabricCanvas() as {
              getObjects: () => unknown[];
              renderAll: () => void;
            } | null;
            if (!fc) return;
            const obj = fc.getObjects().find((o) => {
              const d = (o as { data?: { id?: string } }).data;
              return d?.id === id;
            }) as { data?: Record<string, unknown> } | undefined;
            if (!obj?.data) return;
            if (metres === null) {
              delete obj.data.ceilingHeightM;
              delete obj.data.heightM;
            } else {
              obj.data.ceilingHeightM = metres;
            }
            fc.renderAll();
            setSelectedObj((prev) =>
              prev && prev.id === id
                ? { ...prev, ceilingHeightM: metres ?? undefined }
                : prev,
            );
            scheduleSave();
            toast.success(
              metres === null
                ? "Ceiling height cleared"
                : `Ceiling height set to ${metres.toFixed(2)} m`,
            );
          }}
          onDimensionsChange={(id, dims) => {
            const fc = activeFloor?.canvasRef.current?.getFabricCanvas() as {
              getObjects: () => unknown[];
              remove: (o: unknown) => void;
              add: (o: unknown) => void;
              setActiveObject: (o: unknown) => void;
              renderAll: () => void;
            } | null;
            if (!fc) return;
            const obj = fc.getObjects().find((o) => {
              const d = (o as { data?: { id?: string } }).data;
              return d?.id === id;
            }) as
              | {
                  data?: Record<string, unknown>;
                  set?: (o: object) => void;
                  setCoords?: () => void;
                  points?: { x: number; y: number }[];
                  x1?: number;
                  y1?: number;
                  x2?: number;
                  y2?: number;
                }
              | undefined;
            if (!obj?.data) return;
            if (obj.data.dimLocked) {
              toast.error("Unlock the dimension before editing");
              return;
            }
            const pxPerM =
              activeFloor?.scaleConfig?.pxPerMetre ?? DEFAULT_PX_PER_METRE;

            if (obj.data.type === "room") {
              const pts =
                polygonAbsolutePoints(obj) ??
                (Array.isArray(obj.points) ? obj.points : null);
              if (!pts) {
                toast.error("Could not read room geometry");
                return;
              }
              const current = roomLengthWidthM(pts, pxPerM);
              if (!current) {
                toast.error(
                  "Typed L×W works on rectangular rooms — use handles for irregular shapes",
                );
                return;
              }
              const lengthM = dims.lengthM ?? current.lengthM;
              const widthM = dims.widthM ?? current.widthM;
              const nextPts = resizeRectRoomFromDims(
                pts,
                lengthM,
                widthM,
                pxPerM,
              );
              if (!nextPts) return;
              obj.set?.({ points: nextPts });
              obj.setCoords?.();
              const areaM2 = roomAreaM2(nextPts, pxPerM);
              obj.data = {
                ...obj.data,
                lengthM,
                widthM,
                areaM2: Math.round(areaM2 * 100) / 100,
                areaSource: DIMENSIONS_AREA_SOURCE,
                dimensionsPxPerMetre: pxPerM,
              };
              const roomLabel = fc.getObjects().find((o) => {
                const d = (o as { data?: { type?: string; roomFor?: string } })
                  .data;
                return d?.type === "room-label" && d.roomFor === id;
              }) as { set: (o: object) => void } | undefined;
              roomLabel?.set({
                text: formatRoomLabel(
                  (obj.data.label as string) ?? selectedObj?.label,
                  areaM2,
                ),
              });
              fc.renderAll();
              setSelectedObj((prev) =>
                prev && prev.id === id ? { ...prev, lengthM, widthM } : prev,
              );
              commitRoomPanelEdit(fc, obj, scheduleSave);
              return;
            }

            if (obj.data.type === "wall" && typeof dims.lengthM === "number") {
              const seg = wallAbsoluteSegment(obj);
              if (!seg) return;
              const dx = seg.b.x - seg.a.x;
              const dy = seg.b.y - seg.a.y;
              const curLen = Math.hypot(dx, dy) || 1;
              const scale = (dims.lengthM * pxPerM) / curLen;
              const nx2 = seg.a.x + dx * scale;
              const ny2 = seg.a.y + dy * scale;
              obj.set?.({ x1: seg.a.x, y1: seg.a.y, x2: nx2, y2: ny2 });
              obj.setCoords?.();
              obj.data = { ...obj.data, lengthM: dims.lengthM };
              fc.renderAll();
              setSelectedObj((prev) =>
                prev && prev.id === id
                  ? { ...prev, lengthM: dims.lengthM }
                  : prev,
              );
              commitRoomPanelEdit(fc, obj, scheduleSave);
              return;
            }

            if (
              obj.data.type === "opening" &&
              typeof dims.widthM === "number" &&
              typeof obj.data.hostWallId === "string"
            ) {
              // Stamp the new width, then fire object:modified on the host so
              // SketchCanvas reanchor rematerializes the door/window symbol.
              obj.data = { ...obj.data, widthM: dims.widthM };
              const hostId = obj.data.hostWallId as string;
              const roomEdge = parseRoomEdgeHostWallId(hostId);
              const fabric = fc as {
                fire?: (ev: string, opt: object) => void;
                getObjects: () => unknown[];
                renderAll: () => void;
              };
              let host: unknown | null = null;
              for (const o of fabric.getObjects()) {
                const d = (o as { data?: Record<string, unknown> }).data;
                if (!d) continue;
                if (d.type === "wall" && d.wallId === hostId) {
                  host = o;
                  break;
                }
                if (roomEdge && d.type === "room" && d.id === roomEdge.roomId) {
                  host = o;
                  break;
                }
              }
              if (host) {
                fabric.fire?.("object:modified", { target: host });
              } else {
                toast.error(
                  "Host wall not found — width saved, reselect to refresh",
                );
              }
              fabric.renderAll();
              setSelectedObj((prev) =>
                prev && prev.id === id
                  ? { ...prev, widthM: dims.widthM }
                  : prev,
              );
              commitRoomPanelEdit(fc, obj, scheduleSave);
              toast.success("Opening width updated");
            }
          }}
          onColorChange={(id, fill, stroke) => {
            const fc = activeFloor?.canvasRef.current?.getFabricCanvas() as {
              getObjects: () => unknown[];
              renderAll: () => void;
            } | null;
            if (!fc) return;
            const obj = fc
              .getObjects()
              .find(
                (o) =>
                  (
                    (o as Record<string, unknown>).data as
                      | Record<string, unknown>
                      | undefined
                  )?.id === id,
              ) as Record<string, unknown> | undefined;
            if (obj) {
              (obj as Record<string, unknown>).fill = fill;
              (obj as Record<string, unknown>).stroke = stroke;
            }
            fc.renderAll();
            scheduleSave();
          }}
        />
      </div>

      {importSketchBanner && !guided && (
        <div className="px-3 pb-2">
          <ImportSketchStatusBanner {...importSketchBanner} />
        </div>
      )}

      {/* In-flow dock — full-width horizontal toolbar under the canvas row */}
      <SketchDockToolbar
        toolMode={toolMode}
        guided={guided}
        editorMode={editorMode}
        onEditorModeChange={handleEditorModeChange}
        onToolChange={handleToolChange}
        damageKind={damageKind}
        onDamageKindChange={setDamageKind}
        markerType={markerType}
        onMarkerTypeChange={setMarkerType}
        markerSeverity={markerSeverity}
        onMarkerSeverityChange={setMarkerSeverity}
        equipmentKind={equipmentKind}
        onEquipmentKindChange={setEquipmentKind}
        roomTemplateKind={roomTemplateKind}
        onRoomTemplateKindChange={setRoomTemplateKind}
        onRoomTemplateFlipH={() => {
          setRoomTemplateFlipH((v) => {
            const next = !v;
            toast.success(
              next
                ? "Next L/T room: flipped horizontally"
                : "Horizontal flip off",
            );
            return next;
          });
        }}
        onRoomTemplateFlipV={() => {
          setRoomTemplateFlipV((v) => {
            const next = !v;
            toast.success(
              next
                ? "Next L/T room: flipped vertically"
                : "Vertical flip off",
            );
            return next;
          });
        }}
        onRoomTemplateRotate={() => {
          setRoomTemplateRotateQuarters((q) => {
            const next = (q + 1) % 4;
            toast.success(
              next === 0
                ? "Next L/T room: rotation reset"
                : `Next L/T room: rotated ${next * 90}°`,
            );
            return next;
          });
        }}
        canUndo={historyState.canUndo}
        canRedo={historyState.canRedo}
        onUndo={handleUndo}
        onRedo={handleRedo}
        onZoomIn={() => applyZoom(1.2)}
        onZoomOut={() => applyZoom(0.8)}
        onZoomReset={handleZoomReset}
        onClear={() => {
          if (activeFloor) {
            // RA-7656: the cleared canvas is the floor now. Drop the last
            // snapshot, or the next save posts the old rooms back. Clearing
            // removes every room the route holds for this floor, including
            // legacy room polygons the canvas never loaded as rooms (so no
            // removal event fires for them), hence the explicit mark through
            // the same helper the canvas report uses.
            activeFloor.sketchSnapshot = null;
            markUserRemovedRooms(activeFloor.clientKey);
          }
          activeFloor?.canvasRef.current?.clear();
          scheduleSave();
        }}
        onImportSketch={
          inspectionId && !readonly
            ? async (file: File) => {
                // The room count is for the redraw flow; the toolbar only waits.
                await handleImportSketch(file);
              }
            : undefined
        }
        onScanRoom={
          inspectionId && !readonly && !guided && hasNativeRoomPlan
            ? handleScanRoom
            : undefined
        }
        readonly={readonly || activeFloorPaused}
        density={hubEmbed ? "compact" : "comfortable"}
        className="shrink-0 border-t border-white/10 bg-brand-deep/95"
      />
      </div>

      {roomMoistureSession && !readonly && !guided && (
        <div className="relative shrink-0 flex justify-center gap-2 py-2 px-3">
          <button
            type="button"
            onClick={handleExportRoomMoisturePng}
            className="min-h-10 px-3 rounded-lg bg-brand-harbour-500/20 border border-brand-harbour-400/40 text-brand-harbour-50 text-xs font-medium hover:bg-brand-harbour-500/30"
          >
            Export room moisture PNG
          </button>
          <button
            type="button"
            onClick={() => {
              setToolMode("damage");
              setDamageKind("water");
            }}
            className="min-h-10 px-3 rounded-lg bg-white/10 border border-white/20 text-white/85 text-xs font-medium hover:bg-white/15"
          >
            Freehand water
          </button>
        </div>
      )}

      {/* ── Floor plan underlay panel ───────────────────────── */}
      {/* RA-6922: the scrape API (requireAddon → 402) is the authoritative gate,
          surfaced by the loader as an upgrade CTA. Manual upload needs no add-on. */}
      {!readonly && !guided && (
        <div
          ref={underlayPanelRef}
          className="relative z-10 flex-shrink-0 px-4 pb-4 pt-2 border-t border-white/10 bg-brand-deep"
        >
          {/* One row while both are closed, so neither takes height from the canvas. */}
          <div className="flex flex-wrap items-start gap-3">
          <FloorPlanUnderlayLoader
            defaultAddress={propertyAddress}
            defaultPostcode={propertyPostcode}
            inspectionId={inspectionId}
            floorNumber={activeFloor?.floor.floorNumber ?? 0}
            onApply={handleApplyBackground}
            onClear={handleClearBackground}
            onSuggestRooms={
              underlayReference &&
              !readonly &&
              underlayReference.floorNumber === activeFloor?.floor.floorNumber
                ? handleSuggestReferenceRooms
                : undefined
            }
            hasBackground={!!activeFloor?.backgroundUrl}
            autoFetch={autoFetchFloorPlan && !!propertyAddress}
            openUploadRef={underlayOpenUploadRef}
            className="min-w-60 flex-1 border-white/10"
          />
          {inspectionId && (
            <RedrawFromSourcesPanel
              inspectionId={inspectionId}
              floorNumber={activeFloor?.floor.floorNumber ?? 0}
              onAddOutline={(o) => void handleAddOutline(o)}
              onUseClientPlan={handleUseClientPlan}
              className="rounded-xl border border-white/10 bg-brand-navy/40 px-3 py-2"
            />
          )}
          </div>
          {activeFloor?.backgroundUrl && (
            <UnderlayTransformControls
              value={{
                backgroundScale: activeFloor.backgroundScale,
                backgroundOffsetX: activeFloor.backgroundOffsetX,
                backgroundOffsetY: activeFloor.backgroundOffsetY,
                backgroundLockAspect: activeFloor.backgroundLockAspect,
              }}
              onChange={handleAdjustBackground}
              className="mt-3 rounded-xl border border-white/10 bg-brand-navy/40 p-3"
            />
          )}
        </div>
      )}

      {/* ── Scale calibration modal ─────────────────────────── */}
      {showScaleModal && (
        <SketchScaleModal
          currentScale={activeFloor?.scaleConfig ?? null}
          onCalibrate={handleCalibrate}
          onClose={() => setShowScaleModal(false)}
          canvasEl={getCanvasEl()}
        />
      )}
    </div>
  );
}
