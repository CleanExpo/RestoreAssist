"use client";

import { useState, useEffect, useLayoutEffect, useMemo, useRef } from "react";
import {
  Thermometer,
  Droplets,
  MapPin,
  Camera,
  CheckCircle,
  Plus,
  X,
  ArrowRight,
  Loader2,
  Sparkles,
  ClipboardCheck,
  Trash2,
  Pencil,
  Upload,
  Map,
  Shield,
  Zap,
  Locate,
} from "lucide-react";
import toast from "react-hot-toast";
import { useSession } from "next-auth/react";
import { isRecentlyIssuedCreationKey } from "@/lib/creation-attempt-key";
import { prepareInspectionPhoto, uploadInspectionPhoto } from "@/lib/inspection-photo-upload";
import { apiErrorMessage } from "@/lib/api-error-message";
import { isSignedRow, signedRowRefusal } from "@/lib/evidence/signed-row-guard";
import { cn } from "@/lib/utils";
import {
  buildAffectedAreaPayload,
  hydrateAffectedAreaDraft,
} from "@/lib/forms/affected-area-payload";
import {
  ROOM_TYPES,
  formatRoomZoneLabel,
  newRoomEntryId,
  nextRoomName,
} from "@/lib/forms/room-identity";
import { buildMoistureReadingDraftPayload } from "@/lib/forms/moisture-reading-draft-payload";
import {
  draftSaveFailureMessage,
  saveDraftParts,
  sidecarPart,
  type DraftSavePart,
} from "@/lib/nir-draft-save";
import { clearActiveDraft, setActiveDraft, trackDraftSave } from "@/lib/offline/draft-save-status";
import {
  calculateClassificationPreview as computeClassificationPreview,
  manualClassificationPayload,
  resumedManualClassification,
} from "@/lib/forms/classification-preview";
import {
  fromNormalizedMoistureMapPoint,
  toNormalizedMoistureMapPoint,
} from "@/lib/nir-moisture-map-coordinates";
import { latestEnvironmentalReading } from "@/lib/inspections/latest-environmental-reading";
import { linkedReadingsAreaConflict, unlinkedReadingsAreaAmbiguity } from "@/lib/moisture/reading-room-join";
import {
  isCapacitorIOS,
  getCurrentLocation,
  fireHaptic,
  scheduleFollowUpReminder,
} from "@/lib/capacitor";
import MoistureMappingCanvas from "@/components/inspection/MoistureMappingCanvas";
import { pickReferenceReadings } from "@/lib/iicrc-dry-standards";
import ClassificationSuggestion from "@/components/inspection/ClassificationSuggestion";
import ClaimTypePicker from "@/components/inspection/ClaimTypePicker";
import NIRClaimAssessmentPanel, {
  type NIRClaimAssessmentPanelHandle,
} from "@/components/inspection/NIRClaimAssessmentPanel";
import {
  MakeSafeChecklist,
  type MakeSafeChecklistHandle,
} from "@/components/inspection/MakeSafeChecklist";
import {
  asIicrcClaimType,
  isWaterDamageClaim,
  moistureReadingsRequired,
  type IicrcClaimType,
} from "@/lib/nir-standards-mapping";
import {
  NIR_QUICK_FILL_TEMPLATES,
  NIR_QUICK_FILL_USE_CASES,
} from "@/lib/nir-quick-fill-templates";
import type { MakeSafeChecklistState } from "@/lib/compliance/make-safe-actions";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import {
  affectedAreaFormChanged,
  type AffectedAreaFormValues,
} from "@/lib/inspection/affected-area-form";

interface NIRTechnicianInputFormProps {
  reportId?: string;
  /**
   * RA-8334: an inspection this form already created, carried in the page URL
   * so a reload, dropped connection or app switch reopens the same draft.
   * While it is set the form never creates a second inspection.
   */
  draftInspectionId?: string;
  /** RA-8334: called once the form knows its saved inspection id. */
  onInspectionCreated?: (inspectionId: string) => void;
  /** Pre-fill form from guided interview (e.g. interviewData from URL) */
  initialData?: Record<string, unknown>;
  onComplete?: (inspectionId: string) => void;
  onCancel?: () => void;
}

// Surface types for moisture readings (dropdown only)
const SURFACE_TYPES = [
  "Drywall",
  "Wood",
  "Carpet",
  "Concrete",
  "Tile",
  "Vinyl",
  "Hardwood",
  "Particle Board",
  "Plaster",
  "Other",
];

// Water source types (dropdown only)
const WATER_SOURCES = ["Clean Water", "Grey Water", "Black Water"];

/** The affected-area form as the form itself sets it: on load, after Add and after Cancel. */
function blankAffectedAreaForm(roomName = ""): AffectedAreaFormValues & { affectedSquareFootage: number } {
  return {
    roomType: ROOM_TYPES[0] as string,
    roomName,
    length: 0,
    width: 0,
    height: 2.7, // Default ceiling height
    affectedSquareFootage: 0,
    materials: [],
    waterSource: WATER_SOURCES[0],
    timeSinceLoss: 0,
    originalDescription: null,
  };
}

/** The action a typed-but-unadded room stopped (slice 1 PR-A). */
type UnaddedAreaAction = "save" | "review" | "submit";

// Material types for affected areas
const MATERIAL_TYPES = [
  "Drywall",
  "Carpet",
  "Wood",
  "Tile",
  "Concrete",
  "Vinyl",
  "Hardwood",
  "Particle Board",
  "Plaster",
  "Insulation",
  "Ceiling",
  "Baseboards",
  "Other",
];

// Scope item types (checklist/dropdown only)
const SCOPE_ITEM_TYPES = [
  { id: "remove_carpet", label: "Remove Carpet" },
  { id: "sanitize_materials", label: "Sanitize Materials" },
  { id: "install_dehumidification", label: "Install Dehumidification" },
  { id: "install_air_movers", label: "Install Air Movers" },
  { id: "extract_standing_water", label: "Extract Standing Water" },
  { id: "demolish_drywall", label: "Demolish Drywall" },
  { id: "apply_antimicrobial", label: "Apply Antimicrobial Treatment" },
  { id: "dry_out_structure", label: "Dry Out Structure" },
  { id: "containment_setup", label: "Containment Setup" },
  { id: "ppe_required", label: "PPE Required" },
];

/**
 * RA-8756: the scope lines a draft save sends. Each ticked type is sent as the
 * stored lines the form holds for it, by id. A newly ticked type gets a client
 * id here, recorded in `rowIds` before the request, so a lost reply cannot
 * make the next save add a second line. A specification is sent only for a
 * line whose specification the technician typed in this form and no
 * confirmed save has yet carried (`editedRows`: row id, the unit the server
 * writes, to an edit count). Every other line keeps its stored specification,
 * including a value changed on another screen after the edit was saved. The
 * edit is recorded, never inferred from the displayed value: unticking and
 * ticking a type again, a type with no field, or another line of the same type
 * is not an edit. `sentEdits` are the edit counts this save carries; a
 * confirmed save consumes each one not typed over while the request was out.
 *
 * A stored line (`storedIds`: loaded, or sent by an earlier save) is left out
 * for removal only when the technician agreed to remove that line
 * (`agreedIds`), whatever unticked its type. An unticked type holding a stored
 * line nobody agreed to remove is held back whole: its lines (`withheldIds`)
 * are neither sent nor named, so the server leaves them alone. `namedIds` are
 * the lines this save claims. `removedTypes` are the types held before this
 * save that it removes; a type first held while the request is out is not
 * removed by its reply.
 */
export function scopeLinesForDraftSave(
  selected: ReadonlySet<string>,
  specs: Record<string, string>,
  rowIds: Record<string, string[]>,
  editedRows: Readonly<Record<string, number>>,
  storedIds: ReadonlySet<string>,
  agreedIds: ReadonlySet<string>,
) {
  const withheldIds: string[] = [];
  const removedTypes: string[] = [];
  for (const [typeId, ids] of Object.entries(rowIds)) {
    if (selected.has(typeId)) continue;
    const stored = ids.filter((rowId) => storedIds.has(rowId));
    if (stored.every((rowId) => agreedIds.has(rowId))) removedTypes.push(typeId);
    else withheldIds.push(...stored);
  }
  const sentEdits: Record<string, number> = {};
  const scopeItems = SCOPE_ITEM_TYPES.filter((type) => selected.has(type.id)).flatMap((type) => {
    if (!rowIds[type.id]?.length) rowIds[type.id] = [crypto.randomUUID()];
    return rowIds[type.id].map((rowId) => {
      const editCount = editedRows[rowId];
      if (editCount !== undefined) sentEdits[rowId] = editCount;
      return {
        id: rowId,
        itemType: type.id,
        description: type.label,
        ...(editCount !== undefined && { specification: specs[type.id] || null }),
      };
    });
  });
  // The save claims only what it sends and what it was agreed to remove.
  const namedIds = [
    ...scopeItems.map((item) => item.id),
    ...removedTypes.flatMap((typeId) => rowIds[typeId].filter((rowId) => storedIds.has(rowId))),
  ];
  return { scopeItems, namedIds, withheldIds, removedTypes, sentEdits };
}

/** RA-8756: asked before saved scope lines are unticked. */
function scopeRemovalQuestion(types: ReadonlyArray<{ label: string; count: number }>) {
  return [
    "Remove saved scope lines?",
    types.map(({ label, count }) => `${label}: ${count} saved line${count === 1 ? "" : "s"}`).join("\n"),
    "This form does not show every saved line or its details, such as lines added on the Scope screen, quantities, rates and notes. Saving the draft or submitting will delete them.",
    "Press OK to remove them, or Cancel to keep them.",
  ].join("\n\n");
}

// Equipment types for scope items
const EQUIPMENT_TYPES = [
  "Air Mover",
  "LGR Dehumidifier",
  "Desiccant Dehumidifier",
  "Refrigerant Dehumidifier",
  "Air Scrubber",
  "Thermal Imaging Camera",
  "Moisture Meter",
  "Other",
];

// Water Category options for classification UI
const WATER_CATEGORIES = [
  {
    value: "1",
    label: "Category 1 - Clean Water",
    description: "Sanitary source, no contamination risk",
  },
  {
    value: "2",
    label: "Category 2 - Grey Water",
    description: "Significant contamination, may cause discomfort or sickness",
  },
  {
    value: "3",
    label: "Category 3 - Black Water",
    description: "Grossly contaminated, pathogenic agents present",
  },
];

// Water Class options for classification UI
const WATER_CLASSES = [
  {
    value: "1",
    label: "Class 1 - Slow Rate of Evaporation",
    description: "Minimal water absorption, low evaporation load",
  },
  {
    value: "2",
    label: "Class 2 - Fast Rate of Evaporation",
    description: "Water absorption into materials, moderate evaporation load",
  },
  {
    value: "3",
    label: "Class 3 - Fastest Rate of Evaporation",
    description: "Water absorption from overhead, high evaporation load",
  },
  {
    value: "4",
    label: "Class 4 - Specialty Drying Situations",
    description: "Deep water absorption, specialty drying required",
  },
];

/** A reading taken on a return visit, at a permanent monitoring point. */
const isRoundReading = (reading: { pointId?: string | null }) => Boolean(reading.pointId);

/** An invalidated one is history: it is not shown on the map or moved there. */
const isOnMap = (reading: { pointId?: string | null; invalidatedAt?: string | null }) =>
  !(isRoundReading(reading) && reading.invalidatedAt);

/** One comparable form of a saved pin. Pins are placed to the nearest 0.1%. */
const pinKey = (pin: { mapX?: number | null; mapY?: number | null } | null) =>
  pin?.mapX == null || pin?.mapY == null ? "none" : `${pin.mapX.toFixed(3)},${pin.mapY.toFixed(3)}`;

export default function NIRTechnicianInputForm({
  reportId,
  draftInspectionId,
  onInspectionCreated,
  initialData,
  onComplete,
  onCancel,
}: NIRTechnicianInputFormProps) {
  const { data: session } = useSession();
  const [loading, setLoading] = useState(false);
  const [saving, setSaving] = useState(false);
  const [inspectionId, setInspectionId] = useState<string | null>(null);
  const [creatingInspection, setCreatingInspection] = useState(false);
  const inspectionIdRef = useRef<string | null>(null);
  // RA-8358: names this form to the sync badge until the inspection exists.
  const [draftFormKey] = useState(
    () => `${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`,
  );
  useEffect(() => {
    setActiveDraft({ inspectionId: inspectionId ?? draftInspectionId ?? null, formKey: draftFormKey });
  }, [inspectionId, draftInspectionId, draftFormKey]);
  useEffect(() => () => clearActiveDraft(draftFormKey), [draftFormKey]);
  const makeSafeChecklistRef = useRef<MakeSafeChecklistHandle | null>(null);
  const claimAssessmentRef = useRef<NIRClaimAssessmentPanelHandle | null>(null);
  const inspectionCreationRef = useRef<{
    key: string;
    body: string;
    inFlight: Promise<string | null> | null;
  } | null>(null);
  const legacyUnresolvedKeyRef = useRef<string | null>(null);
  const [creationRecovery, setCreationRecovery] = useState<"idle" | "checking" | "retryable" | "legacy_missing" | "unresolved">("idle");
  const [recoveryCheck, setRecoveryCheck] = useState(0);
  // RA-8334: why a draft named in the URL could not be reopened; null otherwise.
  const [draftLoadError, setDraftLoadError] = useState<string | null>(null);
  const onInspectionCreatedRef = useRef(onInspectionCreated);
  useEffect(() => {
    onInspectionCreatedRef.current = onInspectionCreated;
  });
  const clientIdForCreation = typeof initialData?.clientId === "string" ? initialData.clientId : null;
  const legacyAttemptStorageKey = `ra.nir-inspection-attempt:${reportId ?? "standalone"}:${clientIdForCreation ?? "unlinked"}`;
  const attemptStorageKey = session?.user?.id
    ? `ra.nir-inspection-attempt:${session.user.id}:${reportId ?? "standalone"}:${clientIdForCreation ?? "unlinked"}`
    : null;
  const legacyDismissedStorageKey = attemptStorageKey ? `${attemptStorageKey}:legacy-dismissed` : null;

  // A remount has lost the original request body. Recover only its opaque
  // key from storage, then ask the server for an owner-scoped committed ID.
  useEffect(() => {
    if (!attemptStorageKey) {
      setCreationRecovery("checking");
      return;
    }
    let key: string | null;
    let usingLegacy = false;
    try {
      key = sessionStorage.getItem(attemptStorageKey);
      // Older builds stored the opaque key without a user ID. Read it only
      // when this user has no scoped key; never copy an unverified key into
      // another signed-in user's namespace.
      if (!key) {
        const legacyKey = sessionStorage.getItem(legacyAttemptStorageKey);
        if (legacyKey && legacyKey !== sessionStorage.getItem(legacyDismissedStorageKey!)) {
          key = legacyKey;
          usingLegacy = true;
        }
      }
    } catch {
      setCreationRecovery("unresolved");
      return;
    }
    if (!key) {
      legacyUnresolvedKeyRef.current = null;
      setCreationRecovery("idle");
      return;
    }
    let cancelled = false;
    setCreationRecovery("checking");
    const recover = async () => {
      try {
        const query = new URLSearchParams({ creationStatus: "1" });
        if (reportId) query.set("reportId", reportId);
        if (clientIdForCreation) query.set("clientId", clientIdForCreation);
        const response = await fetch(`/api/inspections?${query}`, {
          headers: { "Idempotency-Key": key },
        });
        if (!response.ok) throw new Error("Inspection recovery read failed");
        const result = await response.json();
        if (cancelled) return;
        const saved = result.inspection;
        const savedClaimType = asIicrcClaimType(saved?.claimType);
        if (result.state === "complete" && typeof saved?.id === "string" &&
            savedClaimType && typeof saved.propertyAddress === "string" &&
            typeof saved.propertyPostcode === "string") {
          setClaimType(savedClaimType);
          setPropertyAddress(saved.propertyAddress);
          setPropertyPostcode(saved.propertyPostcode);
          setInspectionDate(typeof saved.inspectionDate === "string" ? saved.inspectionDate.slice(0, 10) : "");
          setDamageDescription(typeof saved.lossDescription === "string" ? saved.lossDescription : "");
          setTechnicianName(typeof saved.technicianName === "string" ? saved.technicianName : "");
          inspectionIdRef.current = saved.id;
          setInspectionId(saved.id);
          onInspectionCreatedRef.current?.(saved.id);
          try { sessionStorage.removeItem(attemptStorageKey); } catch { /* saved ID is verified */ }
          try {
            if (sessionStorage.getItem(legacyAttemptStorageKey) === key) sessionStorage.removeItem(legacyAttemptStorageKey);
          } catch { /* saved ID is verified */ }
          setCreationRecovery("idle");
        } else if (result.state === "rejected") {
          try {
            sessionStorage.removeItem(attemptStorageKey);
            if (sessionStorage.getItem(legacyAttemptStorageKey) === key) sessionStorage.removeItem(legacyAttemptStorageKey);
            setCreationRecovery("idle");
          } catch {
            setCreationRecovery("unresolved");
          }
        } else if (usingLegacy && (result.state === "retryable_missing" || result.state === "missing")) {
          legacyUnresolvedKeyRef.current = key;
          setCreationRecovery("legacy_missing");
        } else if (result.state === "retryable_missing") {
          setCreationRecovery("retryable");
        } else {
          setCreationRecovery("unresolved");
        }
      } catch {
        if (!cancelled) setCreationRecovery("unresolved");
      }
    };
    void recover();
    return () => { cancelled = true; };
  }, [attemptStorageKey, legacyAttemptStorageKey, legacyDismissedStorageKey, reportId, clientIdForCreation, recoveryCheck]);

  const dismissUnverifiedLegacyAttempt = () => {
    const legacyKey = legacyUnresolvedKeyRef.current;
    if (!legacyKey || !attemptStorageKey || !legacyDismissedStorageKey) return;
    if (!window.confirm("Check your existing inspections first. A previous draft may have been saved. Start a new draft only if you found no matching job. Continue?")) return;
    try {
      if (sessionStorage.getItem(legacyAttemptStorageKey) !== legacyKey ||
          sessionStorage.getItem(attemptStorageKey)) {
        setRecoveryCheck((value) => value + 1);
        return;
      }
      // Keep the old pointer intact for the original user of a shared tab.
      sessionStorage.setItem(legacyDismissedStorageKey, legacyKey);
      if (sessionStorage.getItem(legacyDismissedStorageKey) !== legacyKey) throw new Error("Reset was not retained");
      legacyUnresolvedKeyRef.current = null;
      setCreationRecovery("idle");
    } catch {
      setCreationRecovery("unresolved");
    }
  };

  // Environmental Data
  const [environmentalData, setEnvironmentalData] = useState<{
    ambientTemperature: number | null;
    humidityLevel: number | null;
    dewPoint: number | null;
    airCirculation: boolean;
    weatherConditions: string;
  }>({
    ambientTemperature: null,
    humidityLevel: null,
    dewPoint: null,
    airCirculation: false,
    weatherConditions: "",
  });
  const measuredEnvironmentalData =
    environmentalData.ambientTemperature !== null &&
    environmentalData.humidityLevel !== null
      ? {
          ...environmentalData,
          ambientTemperature: environmentalData.ambientTemperature,
          humidityLevel: environmentalData.humidityLevel,
        }
      : null;
  const hasPartialEnvironmentalData =
    (environmentalData.ambientTemperature === null) !==
    (environmentalData.humidityLevel === null);
  const partialEnvironmentalMessage =
    "Enter both temperature and humidity, or clear both before saving.";

  // Moisture Readings
  const [moistureReadings, setMoistureReadings] = useState<
    Array<{
      id: string;
      location: string;
      surfaceType: string;
      moistureLevel: number;
      depth: "Surface" | "Subsurface";
      /** The permanent point of a return-visit reading. */
      pointId?: string | null;
      point?: { room: string } | null;
      sketchRoomId?: string | null;
      isBaseline?: boolean;
      isMonitoringPoint?: boolean;
      // Loaded with the reading so the classification preview can match a
      // linked reading to its room, as submit does (RA-7610).
      sketchRoom?: { id: string; name: string } | null;
      // RA-8509: selected by the job API so the map can pick valid reference
      // readings. A reading added in this form has neither (no unit means a
      // moisture-content reading; not invalidated).
      unit?: string | null;
      invalidatedAt?: string | null;
      recordedAt?: string | null;
      createdAt?: string | null;
    }>
  >([]);
  // RA-8509: the job's reference readings, so the map colours each reading
  // against its own material's reference and uses the guide only without one.
  const moistureReferences = useMemo(
    () =>
      pickReferenceReadings(
        moistureReadings.map((r) => ({
          surfaceType: r.surfaceType,
          moistureLevel: r.moistureLevel,
          isBaseline: r.isBaseline,
          unit: r.unit,
          invalidatedAt: r.invalidatedAt,
          recordedAt: r.recordedAt,
          createdAt: r.createdAt,
        })),
      ),
    [moistureReadings],
  );
  // B23: the reading and environmental rows this form loaded or has saved.
  // Draft save deletes only these, so a reading captured on another screen
  // after the form opened is never erased.
  const savedReadingIds = useRef<Set<string>>(new Set());
  // Where each return-visit reading's pin was last saved. The round owns the
  // reading; only its pin is moved from this form.
  const savedRoundPins = useRef<Record<string, string>>({});
  const savedEnvironmentalId = useRef<string | null>(null);
  // RA-8756: the same rule for affected areas and scope lines. A scope line
  // added on the Scope screen, by the equipment calculator or by AI scope,
  // and an area added on another screen, are never named, so never deleted.
  const savedAreaIds = useRef<Set<string>>(new Set());
  const savedScopeItemIds = useRef<Set<string>>(new Set());
  // The stored scope lines this form holds, by checkbox type. One type can
  // hold more than one line; a newly ticked type gets a client id on save.
  const scopeRowIds = useRef<Record<string, string[]>>({});
  // The one line per type whose specification the field shows and edits: the
  // first loaded line with a specification, else the type's first line.
  const scopeSpecRowIds = useRef<Record<string, string>>({});
  // The lines whose specification the technician typed in and no confirmed
  // save has carried yet: row id to edit count. Only these send a
  // specification; every other line keeps its stored one.
  const editedScopeSpecRows = useRef<Record<string, number>>({});
  // RA-8388: the server's own words when the last draft save was REFUSED (a
  // 4xx: for example it would change a signed reading, or this person may not
  // save the whole draft); null otherwise.
  const draftRefusalMessage = useRef<string | null>(null);

  // Moisture Mapping (Visual Floor Plan)
  const [moistureMapPoints, setMoistureMapPoints] = useState<
    Array<{
      id: string;
      x: number;
      y: number;
      reading: {
        id: string;
        location: string;
        surfaceType: string;
        moistureLevel: number;
        depth: string;
        notes: string | null;
      };
    }>
  >([]);
  const [floorPlanImageUrl, setFloorPlanImageUrl] = useState<string | null>(
    null,
  );

  const [newMoistureReading, setNewMoistureReading] = useState({
    location: "",
    surfaceType: SURFACE_TYPES[0],
    moistureLevel: 0,
    depth: "Surface" as "Surface" | "Subsurface",
  });

  // Affected Areas
  const [affectedAreas, setAffectedAreas] = useState<
    Array<{
      id: string;
      roomZoneId: string;
      roomType: string;
      customRoomName?: string;
      length: number;
      width: number;
      height: number;
      affectedSquareFootage: number;
      materials: string[];
      waterSource: string;
      timeSinceLoss: number | null;
      originalDescription?: string | null;
      detailsKnown?: boolean;
    }>
  >([]);

  const [editingAffectedAreaId, setEditingAffectedAreaId] = useState<string | null>(null);
  const [recalculateAffectedArea, setRecalculateAffectedArea] = useState(false);

  const [newAffectedArea, setNewAffectedArea] = useState(() => blankAffectedAreaForm());
  // Slice 1 PR-A: what the area form last set itself (load, Add, Cancel, Edit).
  // Set in the same handler as the form, never by an effect, so a save resumed
  // on the next commit compares against the baseline the reset wrote.
  const areaFormBaseline = useRef<AffectedAreaFormValues>(newAffectedArea);
  const resetAreaForm = (
    values: AffectedAreaFormValues & { affectedSquareFootage: number },
    recalculateArea = false,
  ) => {
    areaFormBaseline.current = { ...values, recalculateArea };
    setNewAffectedArea(values);
    setRecalculateAffectedArea(recalculateArea);
  };
  const [unaddedAreaAction, setUnaddedAreaAction] = useState<UnaddedAreaAction | null>(null);
  const [resumeAreaAction, setResumeAreaAction] = useState<UnaddedAreaAction | null>(null);
  const saveDraftInFlight = useRef(false);
  const submitInFlight = useRef(false);

  // Scope Items (checklist)
  const [selectedScopeItems, setSelectedScopeItems] = useState<Set<string>>(
    new Set(),
  );
  const [scopeItemSpecs, setScopeItemSpecs] = useState<Record<string, string>>(
    {},
  );
  // RA-8756: what is ticked and typed now. A save can wait (for the inspection
  // to be created, or for another panel) after the press, and the form stays
  // usable. The save reads this when it sends, never the values captured at the
  // press, so it cannot send a tick the technician has since changed.
  const scopeNow = useRef({ selected: selectedScopeItems, specs: scopeItemSpecs });
  useLayoutEffect(() => {
    scopeNow.current = { selected: selectedScopeItems, specs: scopeItemSpecs };
  });
  // RA-8756: the stored lines the technician has agreed to remove, by row id.
  const agreedScopeRemovals = useRef<Set<string>>(new Set());

  // RA-8756: the one way a technician's action changes the ticked types. A type
  // that holds stored lines is unticked only after asking, because removing it
  // removes every one of them, shown here or not. Returns false on Cancel,
  // having changed nothing. Ticking a type again withdraws the agreement.
  const chooseScopeTypes = (next: ReadonlySet<string>): boolean => {
    const losing = SCOPE_ITEM_TYPES.filter(
      (type) => selectedScopeItems.has(type.id) && !next.has(type.id),
    )
      .map((type) => ({
        label: type.label,
        ids: (scopeRowIds.current[type.id] ?? []).filter((rowId) =>
          savedScopeItemIds.current.has(rowId),
        ),
      }))
      .filter((type) => type.ids.length > 0);
    if (
      losing.length > 0 &&
      !window.confirm(
        scopeRemovalQuestion(losing.map(({ label, ids }) => ({ label, count: ids.length }))),
      )
    ) {
      return false;
    }
    for (const { ids } of losing) {
      for (const rowId of ids) agreedScopeRemovals.current.add(rowId);
    }
    for (const typeId of next) {
      for (const rowId of scopeRowIds.current[typeId] ?? []) {
        agreedScopeRemovals.current.delete(rowId);
      }
    }
    setSelectedScopeItems(new Set(next));
    return true;
  };

  // Manual Classification (optional override)
  const [manualClassification, setManualClassification] = useState<{
    category: string;
    class: string;
  } | null>(null);

  // RA-7709: true once the form has held a complete choice this session
  // (restored on resume or picked). Clearing it afterwards is then sent as an
  // explicit clear; a form that never had one leaves the field out.
  const hadManualChoice = useRef(false);
  // RA-7744: the temperature/humidity a saved dew point was loaded with.
  const hydratedDewPointInputs = useRef<{
    ambientTemperature: number | null;
    humidityLevel: number | null;
  } | null>(null);
  useEffect(() => {
    if (manualClassification?.category && manualClassification.class) {
      hadManualChoice.current = true;
    }
  }, [manualClassification]);

  // Damage description — feeds the auto-classifier
  const [damageDescription, setDamageDescription] = useState("");

  // Equipment Selection
  const [equipmentSelection, setEquipmentSelection] = useState<
    Array<{
      id: string;
      type: string;
      quantity: number;
    }>
  >([]);

  const [newEquipment, setNewEquipment] = useState({
    type: "Air Mover",
    quantity: 1,
  });

  // Drying Duration
  const [dryingDuration, setDryingDuration] = useState(4); // days

  // Photos - Store uploaded photo URLs from Cloudinary
  const [photos, setPhotos] = useState<
    Array<{
      id: string;
      url: string;
      file: File | null;
      originalFile?: File | null;
      uploading?: boolean;
      prepared?: boolean;
      retryKey?: string;
      error?: string | null;
    }>
  >([]);
  const [uploadingPhotos, setUploadingPhotos] = useState(false);
  const photoWorkCount = useRef(0);
  const [deletingPhotoId, setDeletingPhotoId] = useState<string | null>(null);
  const verifiedPhotoCount = photos.filter((photo) =>
    Boolean(photo.url) && !photo.uploading && !photo.error && photo.id !== deletingPhotoId,
  ).length;

  // Claim type — IICRC standard that governs this job. Picked BEFORE evidence
  // capture starts so the correct field surface renders (RA-1029 P1 #7).
  const [claimType, setClaimType] = useState<IicrcClaimType | null>(null);

  // Property Address (required)
  const [propertyAddress, setPropertyAddress] = useState("");
  const [propertyPostcode, setPropertyPostcode] = useState("");
  const [inspectionDate, setInspectionDate] = useState("");

  // RA-1842 — Native iOS only: surface "Use my current location" button so
  // App Review can observe meaningful native functionality (Guideline 4.2).
  const [isNativeIOS, setIsNativeIOS] = useState(false);
  const [locating, setLocating] = useState(false);
  useEffect(() => {
    setIsNativeIOS(isCapacitorIOS());
  }, []);

  const handleUseCurrentLocation = async () => {
    setLocating(true);
    try {
      const coords = await getCurrentLocation();
      if (!coords) {
        await fireHaptic("warning");
        toast.error(
          "Couldn't get your location. Check Location permission in Settings.",
        );
        return;
      }
      const url = new URL("https://nominatim.openstreetmap.org/reverse");
      url.searchParams.set("format", "json");
      url.searchParams.set("lat", String(coords.latitude));
      url.searchParams.set("lon", String(coords.longitude));
      url.searchParams.set("addressdetails", "1");
      const res = await fetch(url.toString(), {
        headers: { "Accept-Language": "en-AU" },
      });
      if (!res.ok) throw new Error("reverse_geocode_failed");
      const data = (await res.json()) as {
        display_name?: string;
        address?: { postcode?: string };
      };
      if (data.display_name) setPropertyAddress(data.display_name);
      if (data.address?.postcode) setPropertyPostcode(data.address.postcode);
      await fireHaptic("success");
      toast.success("Location captured");
    } catch {
      await fireHaptic("warning");
      toast.error("Couldn't reverse-geocode that location");
    } finally {
      setLocating(false);
    }
  };
  const [technicianName, setTechnicianName] = useState("");

  // Validation state
  const [validationErrors, setValidationErrors] = useState<
    Record<string, string>
  >({});

  // Review/Summary step
  const [showReview, setShowReview] = useState(false);

  // Quick Fill feature
  const [showQuickFillModal, setShowQuickFillModal] = useState(false);
  const [quickFillCredits, setQuickFillCredits] = useState<number | null>(null);
  const [hasUnlimitedQuickFill, setHasUnlimitedQuickFill] = useState(false);
  const [loadingCredits, setLoadingCredits] = useState(false);
  const [claimAssessmentSeed, setClaimAssessmentSeed] = useState<Record<
    string,
    unknown
  > | null>(null);
  const [complianceAssessmentSeed, setComplianceAssessmentSeed] = useState<
    Record<string, unknown> | null
  >(null);
  const [makeSafeSeed, setMakeSafeSeed] = useState<MakeSafeChecklistState | null>(
    null,
  );

  const populateQuickFillData = (useCaseId: string) => {
    const template = NIR_QUICK_FILL_TEMPLATES[useCaseId];
    if (!template) {
      toast.error("Unknown Quick Fill template");
      return;
    }
    // RA-8756: a template unticks the types it does not list. Ask before
    // anything on screen changes; Cancel leaves the whole form as it was.
    if (!chooseScopeTypes(new Set(template.selectedScopeItems))) return;

    setPropertyAddress(template.propertyAddress);
    setPropertyPostcode(template.propertyPostcode);
    setTechnicianName(template.technicianName);
    setInspectionDate(template.inspectionDate);
    setDamageDescription(template.damageDescription);
    setEnvironmentalData((prev) => ({
      ...prev,
      ambientTemperature: template.environmentalData.ambientTemperature,
      humidityLevel: template.environmentalData.humidityLevel,
      dewPoint: template.environmentalData.dewPoint,
      airCirculation: template.environmentalData.airCirculation,
      weatherConditions:
        template.environmentalData.weatherConditions ?? prev.weatherConditions,
    }));
    hydratedDewPointInputs.current = {
      ambientTemperature: template.environmentalData.ambientTemperature,
      humidityLevel: template.environmentalData.humidityLevel,
    };

    const readings = template.moistureReadings.map((reading) => ({
      ...reading,
      id: crypto.randomUUID(),
    }));
    setMoistureReadings(readings);
    savedReadingIds.current = new Set(readings.map((reading) => reading.id));

    setAffectedAreas(template.affectedAreas);
    setEquipmentSelection(
      template.equipmentSelection.map((item, index) => ({
        ...item,
        id: `${Date.now()}-${index}`,
      })),
    );
    setDryingDuration(template.dryingDuration);

    setClaimType(template.claimType);
    setManualClassification(
      template.category && template.waterClass
        ? { category: template.category, class: template.waterClass }
        : null,
    );

    setClaimAssessmentSeed(template.assessmentSeed);
    setComplianceAssessmentSeed(template.complianceSeed);
    claimAssessmentRef.current?.applyQuickFillSeed({
      assessment: template.assessmentSeed,
      compliance: template.complianceSeed,
    });

    setMakeSafeSeed(template.makeSafeSeed);
    makeSafeChecklistRef.current?.applySeed(template.makeSafeSeed);

    setShowQuickFillModal(false);
    toast.success("Quick Fill data populated successfully!");
  };

  // Pre-fill form from guided interview (e.g. inspections/new?interviewData=...)
  useEffect(() => {
    if (!initialData || Object.keys(initialData).length === 0) return;
    if (typeof initialData.propertyAddress === "string")
      setPropertyAddress(initialData.propertyAddress);
    if (typeof initialData.propertyPostcode === "string")
      setPropertyPostcode(initialData.propertyPostcode);
    if (typeof initialData.inspectionDate === "string")
      setInspectionDate(initialData.inspectionDate.slice(0, 10));
    if (typeof initialData.damageDescription === "string")
      setDamageDescription(initialData.damageDescription);
    const initialClaim = asIicrcClaimType(
      typeof initialData.claimType === "string" ? initialData.claimType : null,
    );
    if (initialClaim) setClaimType(initialClaim);
    if (typeof initialData.technicianName === "string")
      setTechnicianName(initialData.technicianName);
    // Ambient temperature: interview sends ambientTemperature (from mapping) or temperatureCurrent
    const tempRaw =
      initialData.ambientTemperature ?? initialData.temperatureCurrent;
    if (typeof tempRaw === "number" && !Number.isNaN(tempRaw))
      setEnvironmentalData((prev) => ({
        ...prev,
        ambientTemperature: tempRaw,
      }));
    else if (typeof tempRaw === "string") {
      const t = parseFloat(tempRaw);
      if (!Number.isNaN(t))
        setEnvironmentalData((prev) => ({ ...prev, ambientTemperature: t }));
    }
    // Humidity: interview sends humidityLevel (from mapping) or humidityCurrent
    const humidityRaw =
      initialData.humidityLevel ?? initialData.humidityCurrent;
    if (typeof humidityRaw === "number" && !Number.isNaN(humidityRaw))
      setEnvironmentalData((prev) => ({ ...prev, humidityLevel: humidityRaw }));
    else if (typeof humidityRaw === "string") {
      const h = parseFloat(humidityRaw);
      if (!Number.isNaN(h))
        setEnvironmentalData((prev) => ({ ...prev, humidityLevel: h }));
    }
    if (
      typeof initialData.dewPoint === "number" ||
      typeof initialData.dewPoint === "string"
    ) {
      const d =
        typeof initialData.dewPoint === "string"
          ? parseFloat(initialData.dewPoint)
          : initialData.dewPoint;
      if (!Number.isNaN(d))
        setEnvironmentalData((prev) => ({ ...prev, dewPoint: d }));
    }
    if (typeof initialData.airCirculation === "boolean")
      setEnvironmentalData((prev) => ({
        ...prev,
        airCirculation: initialData.airCirculation as boolean,
      }));
    if (typeof initialData.weatherConditions === "string")
      setEnvironmentalData((prev) => ({
        ...prev,
        weatherConditions: initialData.weatherConditions as string,
      }));
    // RA-7709: interview answers (initialData.waterCategory / waterClass) are
    // not seeded into the manual override. They come from the interview's own
    // derivation, and seeding them recorded an untouched submit as a
    // "Technician manual classification override". The technician's own
    // choice is made with the Category / Class selectors below.
  }, [initialData]);


  // Fetch Quick Fill credits on mount
  useEffect(() => {
    const fetchQuickFillCredits = async () => {
      try {
        const response = await fetch("/api/user/quick-fill-credits");
        if (response.ok) {
          const data = await response.json();
          setQuickFillCredits(data.creditsRemaining);
          setHasUnlimitedQuickFill(data.hasUnlimited || false);
        }
      } catch (error) {
        // Non-fatal: credits display will fall back to 0
        console.error("Failed to fetch Quick Fill credits:", error);
      }
    };
    fetchQuickFillCredits();
  }, []);

  const initializeInspection = async () => {
    if (!reportId && !draftInspectionId) return;

    setLoading(true);
    setDraftLoadError(null);
    try {
      // RA-8334: a draft id from the URL is the inspection this form already
      // created; reopen exactly that one rather than looking up by report.
      const response = draftInspectionId
        ? await fetch(`/api/inspections/${encodeURIComponent(draftInspectionId)}`, {
            method: "GET",
            cache: "no-store",
          })
        : await fetch(`/api/inspections?reportId=${reportId}`, {
            method: "GET",
          });

      if (draftInspectionId && !response.ok) {
        setDraftLoadError(
          "This saved draft could not be reopened. Check your inspections list before starting another.",
        );
      }
      if (response.ok) {
        const data = await response.json();
        if (
          draftInspectionId &&
          (!data.inspection || data.inspection.id !== draftInspectionId)
        ) {
          setDraftLoadError(
            "This saved draft could not be reopened. Check your inspections list before starting another.",
          );
        } else if (
          draftInspectionId &&
          typeof data.inspection.status === "string" &&
          data.inspection.status !== "DRAFT"
        ) {
          setDraftLoadError(
            "This inspection has already been submitted. Open it from your inspections list.",
          );
        } else if (data.inspection) {
          inspectionIdRef.current = data.inspection.id;
          setInspectionId(data.inspection.id);
          // Load existing data
          // RA-7740: the API returns environmentalData as a LIST of readings
          // (EnvironmentalData[]); this form holds one reading. Load the
          // latest; an empty list keeps measurements unknown.
          const latestReading = latestEnvironmentalReading(
            data.inspection.environmentalData,
          );
          savedEnvironmentalId.current = latestReading?.id ?? null;
          const loaded: Array<{ id: string; pointId?: string | null; mapX?: number | null; mapY?: number | null }> =
            data.inspection.moistureReadings ?? [];
          savedReadingIds.current = new Set(
            loaded.filter((reading) => !reading.pointId).map((reading) => reading.id),
          );
          savedRoundPins.current = Object.fromEntries(
            loaded.filter((reading) => reading.pointId).map((reading) => [reading.id, pinKey(reading)]),
          );
          if (latestReading) {
            // RA-7744: a recorded dew point stays as recorded. Remember the
            // temperature/humidity it was saved with; the calculation below
            // only runs once the technician changes one of them.
            if (latestReading.dewPoint != null) {
              hydratedDewPointInputs.current = {
                ambientTemperature: latestReading.ambientTemperature,
                humidityLevel: latestReading.humidityLevel,
              };
            }
            setEnvironmentalData((prev) => ({
              ambientTemperature:
                latestReading.ambientTemperature ?? prev.ambientTemperature,
              humidityLevel: latestReading.humidityLevel ?? prev.humidityLevel,
              dewPoint: latestReading.dewPoint ?? prev.dewPoint,
              airCirculation:
                latestReading.airCirculation ?? prev.airCirculation,
              weatherConditions:
                latestReading.weatherConditions ?? prev.weatherConditions,
            }));
          }
          if (data.inspection.moistureReadings) {
            setMoistureReadings(data.inspection.moistureReadings);

            // Load moisture map points if coordinates exist
            const pointsWithCoords = data.inspection.moistureReadings
              .filter((r: any) => r.mapX !== null && r.mapY !== null && isOnMap(r))
              .map((r: any) => {
                const point = fromNormalizedMoistureMapPoint({
                  mapX: r.mapX,
                  mapY: r.mapY,
                });
                return {
                  id: r.id,
                  ...point,
                  reading: {
                    id: r.id,
                    location: r.location,
                    surfaceType: r.surfaceType,
                    moistureLevel: r.moistureLevel,
                    depth: r.depth,
                    notes: r.notes || null,
                  },
                };
              });
            setMoistureMapPoints(pointsWithCoords);
          }

          if (data.inspection.floorPlanImageUrl) {
            setFloorPlanImageUrl(data.inspection.floorPlanImageUrl);
          }

          // Load photos
          if (data.inspection.photos && Array.isArray(data.inspection.photos)) {
            const loadedPhotos = data.inspection.photos.map((photo: any) => ({
              id: photo.id,
              url: photo.url,
              file: null,
              uploading: false,
            }));
            setPhotos(loadedPhotos);
          }
          if (data.inspection.affectedAreas) {
            setAffectedAreas(
              data.inspection.affectedAreas.map(hydrateAffectedAreaDraft),
            );
            savedAreaIds.current = new Set(
              data.inspection.affectedAreas.map((area: { id: string }) => area.id),
            );
          }
          if (data.inspection.scopeItems) {
            // RA-8756: the form shows only its checkbox types, so it holds
            // only lines of those types. Any other line is never sent or
            // named, and the server keeps it. Stored specifications are
            // loaded, so reopening and saving does not blank them.
            const rowIds: Record<string, string[]> = {};
            const specs: Record<string, string> = {};
            const specRowIds: Record<string, string> = {};
            for (const item of data.inspection.scopeItems as Array<{
              id: string;
              itemType: string;
              specification?: string | null;
            }>) {
              if (!SCOPE_ITEM_TYPES.some((type) => type.id === item.itemType)) continue;
              rowIds[item.itemType] = [...(rowIds[item.itemType] ?? []), item.id];
              if (item.specification && specs[item.itemType] === undefined) {
                specs[item.itemType] = item.specification;
                specRowIds[item.itemType] = item.id;
              }
            }
            for (const [typeId, ids] of Object.entries(rowIds)) specRowIds[typeId] ??= ids[0];
            scopeRowIds.current = rowIds;
            scopeSpecRowIds.current = specRowIds;
            savedScopeItemIds.current = new Set(Object.values(rowIds).flat());
            editedScopeSpecRows.current = {};
            agreedScopeRemovals.current = new Set();
            setSelectedScopeItems(new Set(Object.keys(rowIds)));
            setScopeItemSpecs(specs);
          }
          if (data.inspection.propertyAddress) {
            setPropertyAddress(data.inspection.propertyAddress);
          }
          if (data.inspection.propertyPostcode) {
            setPropertyPostcode(data.inspection.propertyPostcode);
          }
          if (data.inspection.technicianName) {
            setTechnicianName(data.inspection.technicianName);
          }
          setInspectionDate(data.inspection.inspectionDate?.slice(0, 10) ?? "");
          setDamageDescription(data.inspection.lossDescription ?? "");
          const resumedChoice = resumedManualClassification(data.inspection);
          if (resumedChoice) {
            setManualClassification(resumedChoice);
          }
          const hydratedClaim = asIicrcClaimType(data.inspection.claimType);
          if (hydratedClaim) {
            setClaimType(hydratedClaim);
          }
        }
      }
    } catch (error) {
      console.warn("Failed to load inspection data", error);
      if (draftInspectionId) {
        setDraftLoadError(
          "This saved draft could not be reopened. Check your connection, then reload.",
        );
      }
    } finally {
      setLoading(false);
    }
  };

  // Initialize inspection if reportId provided
  // Latest-value ref: initialise only when reportId changes, but always with
  // the current inspectionId / initializer closure.
  const initInspectionRef = useRef({ inspectionId, initializeInspection });
  useEffect(() => {
    initInspectionRef.current = { inspectionId, initializeInspection };
  });
  useEffect(() => {
    const latest = initInspectionRef.current;
    if ((reportId || draftInspectionId) && !latest.inspectionId) {
      latest.initializeInspection();
    }
  }, [reportId, draftInspectionId]);

  // An invalidated reading is history: submit skips it too, so it is left out of
  // the area checks, the classification preview and the suggested average.
  const currentReadings = moistureReadings.filter((reading) => !reading.invalidatedAt);
  const linkedAreaConflict = linkedReadingsAreaConflict(currentReadings, affectedAreas);
  const unlinkedAreaAmbiguity = unlinkedReadingsAreaAmbiguity(currentReadings, affectedAreas);

  const tieredFieldToErrorKey = (fieldName: string): string => {
    if (fieldName === "waterSource") return "affectedAreas";
    if (fieldName === "photos") return "photos";
    if (fieldName === "affectedAreas") return "affectedAreas";
    return fieldName;
  };

  const submissionValidationToast = (errors: Record<string, string>): string => {
    const messages = [...new Set(Object.values(errors))];
    if (messages.length === 1) return messages[0];
    return `Complete ${messages.length} required items before submitting. Fields are highlighted below.`;
  };

  const collectValidationErrors = (options?: {
    forSubmit?: boolean;
  }): Record<string, string> => {
    const forSubmit = options?.forSubmit === true;
    const errors: Record<string, string> = {};

    if (!claimType) {
      errors.claimType =
        "Claim type is required — select the IICRC standard that governs this job";
    }

    if (!propertyAddress.trim()) {
      errors.propertyAddress = "Property address is required";
    }

    if (!propertyPostcode.trim()) {
      errors.propertyPostcode = "Property postcode is required";
    }

    if (moistureReadingsRequired(claimType) && moistureReadings.length === 0) {
      errors.moistureReadings = "At least one moisture reading is required";
    }

    if (affectedAreas.length === 0) {
      errors.affectedAreas = "At least one affected area is required";
    } else {
      // Validate each area has materials
      const areasWithoutMaterials = affectedAreas.filter(
        (a) => !a.materials || a.materials.length === 0,
      );
      if (areasWithoutMaterials.length > 0) {
        errors.affectedAreas =
          "All affected areas must have materials recorded. Edit any area with missing details.";
      } else if (affectedAreas.some((a) => a.length <= 0 || a.width <= 0 || a.height <= 0)) {
        errors.affectedAreas =
          "All affected areas need dimensions. Edit any area with missing details.";
      }
    }
    if (linkedAreaConflict) {
      errors.affectedAreas ??=
        "Each drawn room with linked moisture readings must match its own affected area. Review room links and make area names unique before submitting.";
    }
    if (unlinkedAreaAmbiguity) {
      errors.affectedAreas ??=
        "A location-only moisture reading may refer to a renamed area. Review its location and the affected area name before submitting.";
    }

    // Photos are optional during initial save, but will be validated before final submission
    // Validate that all photos are uploaded (not still uploading) if any photos exist
    const stillUploading = uploadingPhotos || photos.some((p) => p.uploading);
    if (deletingPhotoId) {
      errors.photos = "Please wait for photo removal to finish";
    } else if (stillUploading) {
      errors.photos = "Please wait for all photos to finish uploading";
    } else if (photos.some((photo) => photo.file && photo.error)) {
      errors.photos = "Retry or remove failed photos before submitting";
    }

    // Validate environmental data ranges
    if (
      (environmentalData.ambientTemperature !== null &&
        (environmentalData.ambientTemperature < -20 ||
          environmentalData.ambientTemperature > 55))
    ) {
      errors.temperature = "Temperature must be between -20°C and 55°C";
    }

    if (
      (environmentalData.humidityLevel !== null &&
        (environmentalData.humidityLevel < 0 ||
          environmentalData.humidityLevel > 100))
    ) {
      errors.humidity = "Humidity must be between 0% and 100%";
    }
    if (hasPartialEnvironmentalData) {
      errors.temperature = partialEnvironmentalMessage;
    }

    if (forSubmit) {
      if (!inspectionDate.trim()) {
        errors.inspectionDate =
          "Site attendance date is required before submission";
      }

      if (verifiedPhotoCount === 0) {
        errors.photos =
          "At least one verified photo is required before submission";
      }

      // Matches validateSubmissionPayload on POST …/submit.
      if (moistureReadings.length === 0) {
        errors.moistureReadings =
          "At least one moisture reading is required before submission";
      }

      if (!affectedAreas.some((area) => area.waterSource?.trim())) {
        errors.affectedAreas ??=
          "Water source / loss type is required before submission";
      }
    }

    return errors;
  };

  const _validateForm = (options?: { forSubmit?: boolean }): boolean => {
    const errors = collectValidationErrors(options);
    setValidationErrors(errors);
    return Object.keys(errors).length === 0;
  };

  const applyServerSubmitValidationErrors = (
    payload: {
      missingCritical?: Array<{ field?: string; label?: string }>;
      summary?: string;
    },
  ): string => {
    const errors: Record<string, string> = {};
    for (const field of payload.missingCritical ?? []) {
      const fieldName = field.field ?? "";
      const key = tieredFieldToErrorKey(fieldName);
      const label = field.label?.trim() || "Required field";
      errors[key] = `${label} is required before submission`;
    }
    if (Object.keys(errors).length > 0) {
      setValidationErrors(errors);
      setShowReview(false);
    }
    return payload.summary?.trim() ||
      submissionValidationToast(errors) ||
      "Complete all required fields before submitting";
  };

  const handleAddMoistureReading = () => {
    if (!newMoistureReading.location.trim()) {
      toast.error("Please enter a location");
      return;
    }

    if (
      newMoistureReading.moistureLevel < 0 ||
      newMoistureReading.moistureLevel > 100
    ) {
      toast.error("Moisture level must be between 0% and 100%");
      return;
    }

    setMoistureReadings([
      ...moistureReadings,
      {
        id: crypto.randomUUID(),
        ...newMoistureReading,
      },
    ]);

    setNewMoistureReading({
      location: "",
      surfaceType: SURFACE_TYPES[0],
      moistureLevel: 0,
      depth: "Surface",
    });

    toast.success("Moisture reading added");
  };

  const handleRemoveMoistureReading = (id: string) => {
    // RA-8388: a reading taken in Guided Capture is signed and the draft save
    // refuses to remove it. Say so here, in the one shared wording, instead
    // of "removed" followed by a refusal on every later save.
    const signed = moistureReadings.find((r) => r.id === id);
    if (signed && isSignedRow(signed as { evidenceItemId?: string | null })) {
      toast.error(
        signedRowRefusal("delete", "moistureReading", { ...signed }),
        { duration: 15000 },
      );
      return;
    }
    // Same for a return-visit reading: the draft save keeps every reading taken
    // at a permanent monitoring point, so removing it here would block saving.
    if ((signed as { pointId?: string | null } | undefined)?.pointId) {
      toast.error(
        `The reading at ${signed?.location} was taken on a return visit and can't be removed here.`,
        { duration: 15000 },
      );
      return;
    }
    setMoistureReadings(moistureReadings.filter((r) => r.id !== id));
    toast.success("Moisture reading removed");
  };

  // Calculate area from dimensions
  const calculateArea = (length: number, width: number): number => {
    return length * width;
  };

  // Handle material toggle
  const handleMaterialToggle = (material: string) => {
    const currentMaterials = newAffectedArea.materials;
    if (currentMaterials.includes(material)) {
      setNewAffectedArea({
        ...newAffectedArea,
        materials: currentMaterials.filter((m) => m !== material),
      });
    } else {
      setNewAffectedArea({
        ...newAffectedArea,
        materials: [...currentMaterials, material],
      });
    }
  };

  // Update area when dimensions change
  useEffect(() => {
    if (newAffectedArea.length > 0 && newAffectedArea.width > 0) {
      const calculatedArea = calculateArea(
        newAffectedArea.length,
        newAffectedArea.width,
      );
      setNewAffectedArea((prev) => ({
        ...prev,
        affectedSquareFootage: calculatedArea,
      }));
    }
  }, [newAffectedArea.length, newAffectedArea.width]);

  // Slice 1 PR-A: true only when the room is now in the list, so the
  // unadded-room dialog resumes a save only after a real add.
  const handleAddAffectedArea = (): boolean => {
    const editingArea = editingAffectedAreaId
      ? affectedAreas.find((area) => area.id === editingAffectedAreaId)
      : undefined;
    if (editingAffectedAreaId && !editingArea) {
      toast.error("The area being edited is no longer available");
      return false;
    }
    const roomName = formatRoomZoneLabel(
      newAffectedArea.roomType,
      newAffectedArea.roomName,
    );

    if (!roomName) {
      toast.error("Please select or enter a room name");
      return false;
    }
    if (roomName.length > 200) {
      toast.error("Room name must be 200 characters or fewer");
      return false;
    }

    if (
      affectedAreas.some(
        (area) =>
          area.id !== editingAffectedAreaId &&
          area.roomZoneId.trim().toLocaleLowerCase() ===
          roomName.toLocaleLowerCase(),
      )
    ) {
      toast.error("This room name already exists. Enter a distinct name or number.");
      return false;
    }

    if (newAffectedArea.length <= 0 || newAffectedArea.width <= 0) {
      toast.error("Please enter valid length and width dimensions");
      return false;
    }

    if (newAffectedArea.height <= 0) {
      toast.error("Please enter a valid height dimension");
      return false;
    }

    if (newAffectedArea.materials.length === 0) {
      toast.error("Please select at least one affected material");
      return false;
    }

    const calculatedArea = calculateArea(
      newAffectedArea.length,
      newAffectedArea.width,
    );

    const savedArea = {
      ...editingArea,
      id: editingArea?.id ?? newRoomEntryId(),
      roomZoneId: roomName,
      roomType: newAffectedArea.roomType,
      customRoomName: newAffectedArea.roomName.trim() || undefined,
      length: newAffectedArea.length,
      width: newAffectedArea.width,
      height: newAffectedArea.height,
      affectedSquareFootage: editingArea && !recalculateAffectedArea
        ? editingArea.affectedSquareFootage
        : calculatedArea,
      materials: [...newAffectedArea.materials],
      waterSource: newAffectedArea.waterSource,
      timeSinceLoss: newAffectedArea.timeSinceLoss,
      originalDescription: newAffectedArea.originalDescription,
      detailsKnown: true,
    };
    if ((buildAffectedAreaPayload(savedArea).description?.length ?? 0) > 2000) {
      toast.error("Existing area note is too long with dimensions. Shorten it in the note field before updating.");
      return false;
    }
    setAffectedAreas(editingArea
      ? affectedAreas.map((area) => area.id === editingArea.id ? savedArea : area)
      : [...affectedAreas, savedArea]);
    setEditingAffectedAreaId(null);
    setRecalculateAffectedArea(false);

    resetAreaForm(blankAffectedAreaForm(nextRoomName(
      ROOM_TYPES[0],
      [...affectedAreas.map((area) => area.roomZoneId), roomName],
    )));

    toast.success(editingArea ? "Affected area updated" : "Affected area added");
    return true;
  };

  const handleEditAffectedArea = (area: (typeof affectedAreas)[number]) => {
    setEditingAffectedAreaId(area.id);
    // A form-authored room whose recorded size already equals L×W should keep
    // recalculating when dimensions change. Historical or smaller affected
    // footprints stay unchanged until the technician explicitly opts in.
    const recalculate =
      area.detailsKnown !== false &&
      area.length > 0 &&
      area.width > 0 &&
      Math.abs(area.affectedSquareFootage - area.length * area.width) < 0.01;
    resetAreaForm({
      roomType: area.roomType,
      roomName: area.customRoomName ?? area.roomZoneId,
      length: area.length,
      width: area.width,
      height: area.height,
      affectedSquareFootage: area.affectedSquareFootage,
      materials: [...area.materials],
      waterSource: area.waterSource,
      timeSinceLoss: area.timeSinceLoss,
      originalDescription: area.originalDescription ?? null,
    }, recalculate);
    document.getElementById("affected-area-room-name")?.focus();
  };

  const handleCancelAffectedAreaEdit = () => {
    setEditingAffectedAreaId(null);
    setRecalculateAffectedArea(false);
    resetAreaForm(blankAffectedAreaForm(
      nextRoomName(ROOM_TYPES[0], affectedAreas.map((area) => area.roomZoneId)),
    ));
  };

  const handleRemoveAffectedArea = (id: string) => {
    if (editingAffectedAreaId === id) handleCancelAffectedAreaEdit();
    setAffectedAreas(affectedAreas.filter((a) => a.id !== id));
    toast.success("Affected area removed");
  };

  const handleScopeItemToggle = (itemId: string) => {
    const newSelected = new Set(selectedScopeItems);
    if (newSelected.has(itemId)) {
      // RA-8756: the specification is kept, so ticking the type again before
      // a save shows its stored value. A save that removes the type's lines
      // clears it (saveDraftSnapshot).
      newSelected.delete(itemId);
    } else {
      newSelected.add(itemId);
    }
    chooseScopeTypes(newSelected);
  };

  const uploadSelectedPhoto = async (
    entry: (typeof photos)[number],
    currentInspectionId: string,
  ): Promise<boolean> => {
    if (!entry.file || !entry.retryKey) return false;
    let file = entry.file;
    let prepared = entry.prepared === true;
    setPhotos((prev) => prev.map((photo) =>
      photo.id === entry.id ? { ...photo, uploading: true, error: null } : photo,
    ));
    try {
      if (!prepared) {
        file = await prepareInspectionPhoto(file);
        prepared = true;
        setPhotos((prev) => prev.map((photo) =>
          photo.id === entry.id ? { ...photo, file, prepared } : photo,
        ));
      }
      const saved = await uploadInspectionPhoto(currentInspectionId, file, entry.retryKey);
      setPhotos((prev) => prev.map((photo) =>
        photo.id === entry.id
          ? { id: saved.id, url: saved.url, file: null, uploading: false }
          : photo,
      ));
      return true;
    } catch (cause) {
      const message = cause instanceof Error ? cause.message : "Photo upload failed";
      setPhotos((prev) => prev.map((photo) =>
        photo.id === entry.id
          ? { ...photo, file, prepared, uploading: false, error: message }
          : photo,
      ));
      return false;
    }
  };

  const handlePhotoUpload = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const files = Array.from(e.target.files || []);
    // Always clear so the same file can be re-selected after a blocked attempt
    const resetInput = () => {
      if (e.target) e.target.value = "";
    };
    if (files.length === 0) return;

    if (!claimType) {
      toast.error("Select a claim type before uploading photos");
      resetInput();
      return;
    }
    if (!propertyAddress.trim() || !propertyPostcode.trim()) {
      toast.error("Add the property address and postcode before adding photos");
      resetInput();
      return;
    }

    const entries = files.map((file) => {
      const key = `nir-photo-${crypto.randomUUID()}`;
      return {
        id: `pending-${key}`,
        url: "",
        file,
        originalFile: file,
        uploading: true,
        prepared: false,
        retryKey: key,
        error: null,
      };
    });
    setPhotos((prev) => [...prev, ...entries]);
    photoWorkCount.current++;
    setUploadingPhotos(true);
    try {
      // showToast: an unconfirmed create must say so (and, on a changed retry,
      // tell the user to restore the original details) - RA recovery #2386.
      const currentInspectionId = await ensureInspectionExists(true);
      if (!currentInspectionId) {
        const ids = new Set(entries.map((entry) => entry.id));
        setPhotos((prev) => prev.map((photo) => ids.has(photo.id)
          ? { ...photo, uploading: false, error: "Inspection creation is unconfirmed. Retry this photo to check the same request." }
          : photo,
        ));
        return;
      }
      let savedCount = 0;
      for (const entry of entries) {
        if (await uploadSelectedPhoto(entry, currentInspectionId)) savedCount++;
      }
      if (savedCount === 1) toast.success("Photo attached to the inspection.");
      else if (savedCount > 1) toast.success(`${savedCount} photos attached to the inspection.`);
      if (savedCount < entries.length) {
        toast.error("Some photos could not be attached. Retry the items marked below.");
      }
    } finally {
      photoWorkCount.current--;
      setUploadingPhotos(photoWorkCount.current > 0);
      resetInput();
    }
  };

  const handleRetryPhoto = async (entry: (typeof photos)[number]) => {
    photoWorkCount.current++;
    setUploadingPhotos(true);
    try {
      const currentInspectionId = await ensureInspectionExists(true);
      if (!currentInspectionId) return;
      const saved = await uploadSelectedPhoto(entry, currentInspectionId);
      if (saved) toast.success("Photo attached to the inspection.");
      else toast.error("Photo could not be attached. Retry or save the original file.");
    } finally {
      photoWorkCount.current--;
      setUploadingPhotos(photoWorkCount.current > 0);
    }
  };

  const handleSaveOriginalPhoto = (entry: (typeof photos)[number]) => {
    const original = entry.originalFile ?? entry.file;
    if (!original) return;
    const url = URL.createObjectURL(original);
    const link = document.createElement("a");
    link.href = url;
    link.download = original.name;
    document.body.appendChild(link);
    link.click();
    link.remove();
    window.setTimeout(() => URL.revokeObjectURL(url), 60_000);
  };

  const handleRemoveFailedPhoto = (entry: (typeof photos)[number]) => {
    if (!window.confirm(
      "This upload may have reached the inspection, but attachment was not verified. Save the original photo first. Remove this local selection?",
    )) return;
    setPhotos((prev) => prev.filter((photo) => photo.id !== entry.id));
  };

  const handleRemovePhoto = async (photoId: string) => {
    if (!inspectionId || deletingPhotoId) return;
    if (!window.confirm("Permanently remove this photo from this inspection?")) return;
    setDeletingPhotoId(photoId);
    const path = `/api/inspections/${encodeURIComponent(inspectionId)}/photos`;
    try {
      let removed = false;
      try {
        const response = await fetch(`${path}/${encodeURIComponent(photoId)}`, { method: "DELETE" });
        removed = response.ok;
      } catch {
        // The server may have committed deletion before the response was lost.
      }
      if (!removed) {
        try {
          const readback = await fetch(path, { cache: "no-store" });
          if (readback.ok) {
            const data = await readback.json();
            // GET returns at most 500; absence from a full page does not
            // establish that an older photo was deleted.
            removed = Array.isArray(data?.photos) && data.photos.length < 500 &&
              !data.photos.some((photo: { id?: string }) => photo.id === photoId);
          }
        } catch {
          // Keep the local row when attachment state cannot be verified.
        }
      }
      if (removed) {
        setPhotos((prev) => prev.filter((photo) => photo.id !== photoId));
        toast.success("Photo removed");
      } else {
        toast.error("Could not verify photo removal. The photo remains visible; please try again.");
      }
    } finally {
      setDeletingPhotoId(null);
    }
  };

  // Calculate expected classification preview
  const calculateClassificationPreview = () =>
    computeClassificationPreview({
      affectedAreas,
      moistureReadings: currentReadings,
      environmentalData: measuredEnvironmentalData,
      manualClassification,
    });

  const persistMakeSafeChecklist = async () => {
    const readiness = makeSafeChecklistRef.current?.readiness();
    if (readiness && !readiness.ok) {
      throw new Error(readiness.message);
    }
    await makeSafeChecklistRef.current?.persist();
  };

  const persistClaimAssessment = async () => {
    await claimAssessmentRef.current?.persist();
  };

  const persistInspectionSidecars = async () => {
    await persistMakeSafeChecklist();
    await persistClaimAssessment();
  };

  const handleReview = async () => {
    if (stopForUnaddedArea("review")) return;
    const errors = collectValidationErrors({ forSubmit: true });
    setValidationErrors(errors);
    if (Object.keys(errors).length > 0) {
      toast.error(submissionValidationToast(errors));
      return;
    }
    if (inspectionId) {
      try {
        await persistInspectionSidecars();
      } catch (error: unknown) {
        const message =
          error instanceof Error ? error.message : "Could not save inspection evidence";
        toast.error(message);
        return;
      }
    }
    setShowReview(true);
  };


  // Auto-create inspection when property info is entered
  const ensureInspectionExists = (showToast = false): Promise<string | null> => {
    // This ref is updated before React renders, so overlapping actions share
    // one creation request and continue against the same saved inspection.
    const knownId = inspectionIdRef.current || inspectionId;
    if (knownId) return Promise.resolve(knownId);
    // RA-8334: this page already names a saved draft. Until it has reopened,
    // creating would split the job across two inspections.
    if (draftInspectionId) {
      if (showToast) toast.error(draftLoadError ?? "The saved draft is still loading.");
      return Promise.resolve(null);
    }
    const pending = inspectionCreationRef.current;
    if (pending?.inFlight) return pending.inFlight;
    if (!attemptStorageKey) {
      setCreationRecovery("unresolved");
      if (showToast) toast.error("Signed-in account unavailable for inspection creation.");
      return Promise.resolve(null);
    }
    let storedKey: string | null;
    try {
      storedKey = sessionStorage.getItem(attemptStorageKey);
    } catch {
      setCreationRecovery("unresolved");
      if (showToast) toast.error("Inspection creation cannot be verified while browser storage is unavailable.");
      return Promise.resolve(null);
    }
    if (creationRecovery === "checking" || creationRecovery === "unresolved" || creationRecovery === "legacy_missing" ||
        (storedKey && !pending && creationRecovery !== "retryable") ||
        (storedKey && pending && storedKey !== pending.key) ||
        (creationRecovery === "retryable" && !storedKey)) {
      if (creationRecovery !== "legacy_missing") setCreationRecovery("unresolved");
      if (showToast) toast.error("Inspection creation is unconfirmed. Check its status before trying again.");
      return Promise.resolve(null);
    }
    if (!claimType || !propertyAddress.trim() || !propertyPostcode.trim()) {
      return Promise.resolve(null);
    }

    const body = JSON.stringify({
      reportId,
      clientId: clientIdForCreation ?? undefined,
      propertyAddress,
      propertyPostcode,
      inspectionDate: inspectionDate || null,
      lossDescription: damageDescription.trim() || undefined,
      technicianName: technicianName || undefined,
      claimType,
    });
    if (pending && pending.body !== body) {
      if (showToast) toast.error(
        "Inspection creation is unconfirmed. Restore the original claim type, address, postcode, attendance, description and technician before retrying.",
      );
      return Promise.resolve(null);
    }
    const attempt = pending ?? {
      key: storedKey && creationRecovery === "retryable"
        ? storedKey : `nir-inspection-${Date.now()}-${crypto.randomUUID()}`,
      body,
      inFlight: null,
    };
    if (!isRecentlyIssuedCreationKey(attempt.key, "nir-inspection")) {
      setCreationRecovery("unresolved");
      if (showToast) toast.error("Inspection creation is unconfirmed. Check its status before trying again.");
      return Promise.resolve(null);
    }
    try {
      sessionStorage.setItem(attemptStorageKey, attempt.key);
      if (sessionStorage.getItem(attemptStorageKey) !== attempt.key) {
        throw new Error("Inspection attempt key was not retained");
      }
    } catch {
      setCreationRecovery("unresolved");
      if (showToast) toast.error("Inspection creation cannot be verified while browser storage is unavailable.");
      return Promise.resolve(null);
    }
    inspectionCreationRef.current = attempt;
    setCreatingInspection(true);

    const inFlight = (async (): Promise<string | null> => {
      try {
        const response = await fetch("/api/inspections", {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "Idempotency-Key": attempt.key,
          },
          // Keep the exact body with this key if the server committed but its
          // response was lost. POST /api/inspections uses withIdempotency.
          body: attempt.body,
        });
        if (response.ok) {
          const data = await response.json();
          const savedId = data?.inspection?.id;
          if (typeof savedId !== "string" || !savedId) {
            throw new Error("Inspection creation could not be verified");
          }
          inspectionIdRef.current = savedId;
          setInspectionId(savedId);
          onInspectionCreatedRef.current?.(savedId);
          inspectionCreationRef.current = null;
          setCreationRecovery("idle");
          try { sessionStorage.removeItem(attemptStorageKey); } catch { /* saved ID is verified */ }
          try {
            if (sessionStorage.getItem(legacyAttemptStorageKey) === attempt.key) sessionStorage.removeItem(legacyAttemptStorageKey);
          } catch { /* saved ID is verified */ }
          return savedId;
        }
        const error = await response.json().catch(() => null);
        const message = (typeof error?.error === "string" && error.error) ||
          error?.error?.message || "Failed to create inspection";
        // Only a pending idempotency reservation, timeout, rate limit, or
        // server failure may have committed without a usable response.
        // Report/client/property conflicts are definite 409s: rotate the key
        // so a corrected form can be submitted without a cached rejection.
        const pendingConflict = response.status === 409 &&
          (message === "A request with this Idempotency-Key is already in progress. Retry shortly." ||
            message.includes("could not be verified") ||
            message.includes("reused with a different request body"));
        if (response.status >= 400 && response.status < 500 &&
            !pendingConflict && ![401, 403, 408, 425, 429].includes(response.status)) {
          inspectionCreationRef.current = null;
          try {
            sessionStorage.removeItem(attemptStorageKey);
            setCreationRecovery("idle");
          } catch { setCreationRecovery("unresolved"); }
        } else if (creationRecovery === "retryable" && pendingConflict) {
          setCreationRecovery("unresolved");
        }
        if (showToast) toast.error(message);
      } catch {
        if (showToast) toast.error("Inspection creation could not be verified. Retry to check the same request.");
      } finally {
        if (inspectionCreationRef.current === attempt) attempt.inFlight = null;
        setCreatingInspection(false);
      }
      return null;
    })();
    attempt.inFlight = inFlight;
    return inFlight;
  };

  const pinOf = (readingId: string) => {
    const mapPoint = moistureMapPoints.find((point) => point.id === readingId);
    return mapPoint ? toNormalizedMoistureMapPoint(mapPoint) : null;
  };

  const saveDraftSnapshot = async (currentInspectionId: string) => {
    draftRefusalMessage.current = null;
    if (hasPartialEnvironmentalData) {
      throw new Error(partialEnvironmentalMessage);
    }
    // B23: every row carries its id, and baseIds names the rows this form
    // loaded or sent. The server deletes only those the form no longer holds.
    // Ids are recorded before sending: if the reply is lost after the save
    // committed, the next save still knows these rows are the form's own.
    // Return-visit readings have their own save: neither sent nor named here.
    const formReadings = moistureReadings.filter((reading) => !isRoundReading(reading));
    const readingIds = formReadings.map((reading) => reading.id);
    for (const readingId of readingIds) savedReadingIds.current.add(readingId);
    const environmentalId = measuredEnvironmentalData
      ? (savedEnvironmentalId.current ??= crypto.randomUUID())
      : null;
    // RA-8756: areas and scope lines too.
    const areaIds = affectedAreas.map((area) => area.id);
    for (const areaId of areaIds) savedAreaIds.current.add(areaId);
    const { scopeItems, namedIds, withheldIds, removedTypes, sentEdits } = scopeLinesForDraftSave(
      scopeNow.current.selected, scopeNow.current.specs, scopeRowIds.current, editedScopeSpecRows.current,
      savedScopeItemIds.current, agreedScopeRemovals.current,
    );
    for (const item of scopeItems) savedScopeItemIds.current.add(item.id);
    const response = await fetch(
      `/api/inspections/${currentInspectionId}/draft-snapshot`,
      {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          lossDescription: damageDescription.trim(),
          inspectionDate: inspectionDate || null,
          technicianName: technicianName.trim(),
          environmentalData: measuredEnvironmentalData && {
            ...measuredEnvironmentalData,
            id: environmentalId,
          },
          baseIds: {
            moistureReadings: [...savedReadingIds.current],
            environmentalData: savedEnvironmentalId.current
              ? [savedEnvironmentalId.current]
              : [],
            affectedAreas: [...savedAreaIds.current],
            scopeItems: namedIds,
          },
          moistureReadings: formReadings.map((reading) => {
            const normalizedPoint = pinOf(reading.id);
            return buildMoistureReadingDraftPayload(reading, normalizedPoint);
          }),
          affectedAreas: affectedAreas.map(buildAffectedAreaPayload),
          scopeItems,
          manualClassification: manualClassificationPayload(
            manualClassification,
            hadManualChoice.current,
          ),
        }),
      },
    );

    if (!response.ok) {
      const data = await response.json().catch(() => null);
      // RA-8388: a 4xx is the server refusing and saying why. Kept so Save
      // Draft can show those words; see its toast. A 5xx is a fault, where
      // "try again" is the right advice, so it is not kept.
      if (response.status >= 400 && response.status < 500) {
        draftRefusalMessage.current = apiErrorMessage(data);
      }
      throw new Error(
        apiErrorMessage(data) ?? "Failed to synchronise inspection draft",
      );
    }
    // Confirmed: rows the form removed are gone, so stop naming them.
    savedReadingIds.current = new Set(readingIds);
    savedEnvironmentalId.current = environmentalId;
    savedAreaIds.current = new Set(areaIds);
    savedScopeItemIds.current = new Set([...scopeItems.map((item) => item.id), ...withheldIds]);
    // Stored now, so later saves leave the line's specification alone, unless
    // the technician typed again while the request was out.
    for (const [rowId, editCount] of Object.entries(sentEdits)) {
      if (editedScopeSpecRows.current[rowId] === editCount) delete editedScopeSpecRows.current[rowId];
    }
    // A removed type's lines are gone, with their specifications; ticking
    // it again starts a new line with an empty field.
    for (const typeId of removedTypes) {
      for (const rowId of scopeRowIds.current[typeId] ?? []) {
        delete editedScopeSpecRows.current[rowId];
        agreedScopeRemovals.current.delete(rowId);
      }
      delete scopeRowIds.current[typeId];
      delete scopeSpecRowIds.current[typeId];
    }
    if (removedTypes.length > 0) {
      setScopeItemSpecs((prev) => {
        const next = { ...prev };
        for (const typeId of removedTypes) delete next[typeId];
        return next;
      });
    }
    // Last, so a pin that fails leaves everything above recorded as saved.
    for (const reading of moistureReadings.filter((row) => isRoundReading(row) && isOnMap(row))) {
      const pin = pinOf(reading.id);
      if (savedRoundPins.current[reading.id] === pinKey(pin)) continue;
      const moved = await fetch(`/api/inspections/${currentInspectionId}/moisture/${reading.id}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ mapX: pin?.mapX ?? null, mapY: pin?.mapY ?? null }),
      });
      if (!moved.ok) throw new Error(`The map pin for ${reading.location} could not be saved. Save again to retry.`);
      savedRoundPins.current[reading.id] = pinKey(pin);
    }
  };

  const submitInspection = async () => {
    const errors = collectValidationErrors({ forSubmit: true });
    setValidationErrors(errors);
    if (Object.keys(errors).length > 0) {
      toast.error(submissionValidationToast(errors));
      setShowReview(false);
      return;
    }

    setSaving(true);

    try {
      // Step 1: Ensure inspection exists (should already exist from auto-create)
      let currentInspectionId = inspectionId;

      if (!currentInspectionId) {
        currentInspectionId = await ensureInspectionExists(false);
        if (!currentInspectionId) {
          throw new Error("Could not prepare the inspection draft for submission");
        }
      }

      await persistInspectionSidecars();

      // A draft save is a snapshot. Synchronise the editable child records in
      // one transaction so retries and repeated saves cannot append duplicates.
      await saveDraftSnapshot(currentInspectionId);

      // Save floor plan image URL if one has been uploaded.
      if (floorPlanImageUrl) {
        const floorPlanRes = await fetch(
          `/api/inspections/${currentInspectionId}/floor-plan`,
          {
            method: "PUT",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
              imageUrl: floorPlanImageUrl,
            }),
          },
        );
        if (!floorPlanRes.ok) throw new Error("Failed to save floor plan");
      }

      // Photos are already uploaded to Cloudinary via handlePhotoUpload.
      // No need to upload again here - they're already saved in the database

      // Submit for processing.
      const submitResponse = await fetch(
        `/api/inspections/${currentInspectionId}/submit`,
        {
          method: "POST",
          headers: {
            "Idempotency-Key": `inspection-submit-${currentInspectionId}`,
          },
        },
      );

      if (!submitResponse.ok) {
        const error = await submitResponse.json().catch(() => null);
        if (submitResponse.status === 400 && Array.isArray(error?.missingCritical)) {
          throw new Error(applyServerSubmitValidationErrors(error));
        }
        const blockers = Array.isArray(error?.blockers)
          ? error.blockers
              .map((b: { label?: string }) => b?.label)
              .filter(Boolean)
              .join("; ")
          : "";
        const missingLabels = Array.isArray(error?.missingCritical)
          ? error.missingCritical
              .map((f: { label?: string }) => f?.label)
              .filter(Boolean)
              .join(", ")
          : "";
        throw new Error(
          [
            apiErrorMessage(error) || "Submission could not be completed",
            missingLabels,
            blockers,
          ]
            .filter(Boolean)
            .join(" — "),
        );
      }

      void fireHaptic("success");
      toast.success(
        "Inspection submitted. Classification and scope are being prepared.",
      );

      // RA-1842 — Native iOS only: offer to schedule a local follow-up
      // notification right after submission. Reviewers see real native
      // notification permission + scheduling, satisfying Guideline 4.2.
      if (currentInspectionId && isNativeIOS) {
        void offerFollowUpReminder(currentInspectionId, propertyAddress);
      }

      if (onComplete && currentInspectionId) {
        onComplete(currentInspectionId);
      }
    } catch (error: any) {
      void fireHaptic("warning");
      toast.error(error.message || "Failed to submit inspection");
    } finally {
      setSaving(false);
    }
  };

  // Lightweight prompt that schedules a +24h local notification when the
  // user confirms. No-op if not running in the iOS shell or permission
  // denied. Stays below the modal threshold to keep the submit path fast.
  async function offerFollowUpReminder(
    inspectionId: string,
    address: string,
  ): Promise<void> {
    const wantsReminder = window.confirm(
      "Schedule a 24-hour follow-up reminder for this site?",
    );
    if (!wantsReminder) return;
    const ok = await scheduleFollowUpReminder({
      id: Math.floor(Date.now() / 1000) % 2_147_483_647,
      title: "Re-check site",
      body: address ? `Follow-up due: ${address}` : "Follow-up inspection due",
      at: new Date(Date.now() + 24 * 60 * 60 * 1000),
      extra: { inspectionId },
    });
    if (ok) toast.success("Reminder scheduled for 24 hours");
  }

  // Calculate dew point (simplified)
  useEffect(() => {
    const temp = environmentalData.ambientTemperature;
    const humidity = environmentalData.humidityLevel;
    if (temp === null || humidity === null) {
      setEnvironmentalData((prev) =>
        prev.dewPoint === null ? prev : { ...prev, dewPoint: null },
      );
      return;
    }
    // RA-7744: do not overwrite a saved dew point on load.
    const saved = hydratedDewPointInputs.current;
    if (saved) {
      if (
        (saved.ambientTemperature ?? temp) === temp &&
        (saved.humidityLevel ?? humidity) === humidity
      ) {
        return;
      }
      hydratedDewPointInputs.current = null;
    }
    // Simplified dew point calculation (Magnus formula approximation)
    const dewPoint = temp - (100 - humidity) / 5;
    setEnvironmentalData((prev) => ({
      ...prev,
      dewPoint: Math.round(dewPoint * 10) / 10,
    }));
  }, [environmentalData.ambientTemperature, environmentalData.humidityLevel]);

  // Slice 1 PR-A: a room typed into the area form but not added was left out
  // of the save without a word. Save Draft, Review and Submit stop here first
  // and ask: add the room, or discard what was typed.
  function stopForUnaddedArea(action: UnaddedAreaAction): boolean {
    const current = { ...newAffectedArea, recalculateArea: recalculateAffectedArea };
    if (!affectedAreaFormChanged(current, areaFormBaseline.current)) return false;
    // Submit is pressed on the review screen; the form (and the dialog) live
    // on the edit screen.
    if (action === "submit") setShowReview(false);
    setUnaddedAreaAction(action);
    return true;
  }

  const runSaveDraft = () => trackDraftSave(async () => {
      // Save draft (auto-create inspection and save data without requiring photos).
      // RA-8330: trackDraftSave owns the badge outcome; only `return true`
      // counts as saved, every other exit reports a failed save.
      // Which side panels the technician could see at the press.
      const makeSafeWasOnScreen = makeSafeChecklistRef.current != null;
      const claimPanelWasOnScreen = claimAssessmentRef.current != null;
      try {
        setSaving(true);
        if (!claimType) {
          toast.error("Please select a claim type first");
          setSaving(false);
          return false;
        }
        if (!propertyAddress.trim() || !propertyPostcode.trim()) {
          toast.error("Please enter property address and postcode first");
          setSaving(false);
          return false;
        }
        if (hasPartialEnvironmentalData) {
          toast.error(partialEnvironmentalMessage);
          setSaving(false);
          return false;
        }

        let currentInspectionId =
          inspectionId || (await ensureInspectionExists(false));

        if (!currentInspectionId) {
          toast.error(
            draftInspectionId
              ? (draftLoadError ?? "The saved draft is still loading.")
              : "Failed to create inspection. Please try again.",
          );
          setSaving(false);
          return false;
        }

        {
          // RA-8330: a draft is unfinished work, so the submit-only
          // make-safe readiness check must not block it. Each part
          // saves on its own and every failure is named.
          const parts: DraftSavePart[] = [
            {
              label: "inspection details",
              run: () => saveDraftSnapshot(currentInspectionId),
            },
            sidecarPart("make-safe checklist", {
              panel: () => makeSafeChecklistRef.current,
              hasPendingData: () => makeSafeSeed !== null,
              wasOnScreen: makeSafeWasOnScreen,
            }),
            sidecarPart("claim assessment", {
              panel: () => claimAssessmentRef.current,
              hasPendingData: () =>
                Boolean(claimAssessmentSeed || complianceAssessmentSeed),
              wasOnScreen: claimPanelWasOnScreen,
            }),
          ];
          if (floorPlanImageUrl) {
            parts.push({
              label: "floor plan",
              run: async () => {
                const floorPlanResponse = await fetch(
                  `/api/inspections/${currentInspectionId}/floor-plan`,
                  {
                    method: "PUT",
                    headers: { "Content-Type": "application/json" },
                    body: JSON.stringify({ imageUrl: floorPlanImageUrl }),
                  },
                );
                if (!floorPlanResponse.ok) {
                  throw new Error("Failed to save floor plan");
                }
              },
            });
          }

          const result = await saveDraftParts(parts);
          if (!result.ok) {
            // RA-8388: a refused draft save is shown in the server's
            // words (which reading, who may save, what to do). "Try
            // Save Draft again" cannot clear a refusal, so that line
            // is kept for the other parts only.
            const refusal = draftRefusalMessage.current;
            const others = refusal
              ? result.failures.filter((f) => f.message !== refusal)
              : result.failures;
            if (refusal) toast.error(refusal, { duration: 15000 });
            if (others.length > 0) {
              toast.error(draftSaveFailureMessage(others));
            }
            return false;
          }

          toast.success("Draft saved.");
          return true;
        }
      } catch (error: any) {
        toast.error(error.message || "Failed to save draft");
        return false;
      } finally {
        setSaving(false);
      }
    }, () => ({
      // RA-8358: report under the inspection this save was for, read
      // after the attempt so a save that created it uses the new id.
      inspectionId: inspectionIdRef.current ?? inspectionId ?? draftInspectionId ?? null,
      formKey: draftFormKey,
    }), session?.user?.id ?? null);

  function handleSaveDraft() {
    if (stopForUnaddedArea("save")) return;
    if (saveDraftInFlight.current) return;
    saveDraftInFlight.current = true;
    void runSaveDraft().finally(() => {
      saveDraftInFlight.current = false;
    });
  }

  async function handleSubmit() {
    if (stopForUnaddedArea("submit")) return;
    if (submitInFlight.current) return;
    submitInFlight.current = true;
    try {
      await submitInspection();
    } finally {
      submitInFlight.current = false;
    }
  }

  // Runs the action the technician pressed once the dialog's Add room or
  // Discard has committed, so it reads the updated rooms and baseline. The
  // request is cleared before the action runs: a second effect pass (React
  // StrictMode) then finds nothing to run.
  useEffect(() => {
    if (!resumeAreaAction) return;
    const action = resumeAreaAction;
    setResumeAreaAction(null);
    if (action === "save") handleSaveDraft();
    else if (action === "review") void handleReview();
    else void handleSubmit();
    // eslint-disable-next-line react-hooks/exhaustive-deps -- runs once per resume request
  }, [resumeAreaAction]);

  const handleUnaddedAreaAdd = () => {
    const action = unaddedAreaAction;
    const added = handleAddAffectedArea();
    setUnaddedAreaAction(null);
    // A failed Add keeps the typed room and its error toast; nothing is sent.
    if (added && action) setResumeAreaAction(action);
  };

  const handleUnaddedAreaDiscard = () => {
    const action = unaddedAreaAction;
    if (editingAffectedAreaId) handleCancelAffectedAreaEdit();
    else {
      const { recalculateArea, ...baseline } = areaFormBaseline.current;
      resetAreaForm({ ...baseline, affectedSquareFootage: 0 }, recalculateArea ?? false);
    }
    setUnaddedAreaAction(null);
    if (action) setResumeAreaAction(action);
  };

  if (loading) {
    return (
      <div className="flex items-center justify-center py-12">
        <Loader2 className="w-8 h-8 animate-spin text-brand-harbour-500" />
      </div>
    );
  }

  // RA-7709: includes the technician's choice when both fields are set — the
  // same rule the draft save and the submit route apply.
  const classificationPreview = calculateClassificationPreview();

  // Review/Summary View
  if (showReview) {
    return (
      <div
        className={cn(
          "max-w-8xl mx-auto space-y-6",
          "text-neutral-900 dark:text-neutral-100",
        )}
      >
        <div className="mb-6">
          <h2
            className={cn(
              "text-2xl font-semibold mb-2",
              "text-neutral-900 dark:text-white",
            )}
          >
            Review & Submit Inspection
          </h2>
          <p className={cn("text-neutral-600 dark:text-slate-400")}>
            Confirm the record below. After submission, classification and scope
            are generated from the saved evidence.
          </p>
        </div>

        {/* Property Information Summary */}
        <div
          className={cn(
            "p-6 rounded-lg border",
            "bg-white dark:bg-slate-800/30 border-neutral-200 dark:border-slate-700/50",
          )}
        >
          <h3
            className={cn(
              "text-lg font-semibold mb-4 flex items-center gap-2",
              "text-neutral-900 dark:text-white",
            )}
          >
            <MapPin className="w-5 h-5" />
            Property Information
          </h3>
          <div className="grid grid-cols-1 md:grid-cols-2 gap-4 text-sm">
            <div>
              <span className={cn("text-neutral-600 dark:text-slate-400")}>
                Address:
              </span>
              <p
                className={cn(
                  "font-medium",
                  "text-neutral-900 dark:text-white",
                )}
              >
                {propertyAddress}
              </p>
            </div>
            <div>
              <span className={cn("text-neutral-600 dark:text-slate-400")}>
                Postcode:
              </span>
              <p
                className={cn(
                  "font-medium",
                  "text-neutral-900 dark:text-white",
                )}
              >
                {propertyPostcode}
              </p>
            </div>
            {technicianName && (
              <div>
                <span className={cn("text-neutral-600 dark:text-slate-400")}>
                  Technician:
                </span>
                <p
                  className={cn(
                    "font-medium",
                    "text-neutral-900 dark:text-white",
                  )}
                >
                  {technicianName}
                </p>
              </div>
            )}
          </div>
        </div>

        {/* Environmental Data Summary */}
        <div
          className={cn(
            "p-6 rounded-lg border",
            "bg-white dark:bg-slate-800/30 border-neutral-200 dark:border-slate-700/50",
          )}
        >
          <h3
            className={cn(
              "text-lg font-semibold mb-4 flex items-center gap-2",
              "text-neutral-900 dark:text-white",
            )}
          >
            <Thermometer className="w-5 h-5" />
            Environmental Data
          </h3>
          <div className="grid grid-cols-2 md:grid-cols-4 gap-4 text-sm">
            <div>
              <span className={cn("text-neutral-600 dark:text-slate-400")}>
                Temperature:
              </span>
              <p
                className={cn(
                  "font-medium",
                  "text-neutral-900 dark:text-white",
                )}
              >
                {environmentalData.ambientTemperature === null
                  ? "Not recorded"
                  : `${environmentalData.ambientTemperature}°C`}
              </p>
            </div>
            <div>
              <span className={cn("text-neutral-600 dark:text-slate-400")}>
                Humidity:
              </span>
              <p
                className={cn(
                  "font-medium",
                  "text-neutral-900 dark:text-white",
                )}
              >
                {environmentalData.humidityLevel === null
                  ? "Not recorded"
                  : `${environmentalData.humidityLevel}%`}
              </p>
            </div>
            <div>
              <span className={cn("text-neutral-600 dark:text-slate-400")}>
                Dew Point:
              </span>
              <p
                className={cn(
                  "font-medium",
                  "text-neutral-900 dark:text-white",
                )}
              >
                {environmentalData.dewPoint === null
                  ? "Not recorded"
                  : `${environmentalData.dewPoint.toFixed(1)}°C`}
              </p>
            </div>
            <div>
              <span className={cn("text-neutral-600 dark:text-slate-400")}>
                Air Circulation:
              </span>
              <p
                className={cn(
                  "font-medium",
                  "text-neutral-900 dark:text-white",
                )}
              >
                {environmentalData.ambientTemperature === null ||
                environmentalData.humidityLevel === null
                  ? "Not recorded"
                  : environmentalData.airCirculation
                    ? "Yes"
                    : "No"}
              </p>
            </div>
          </div>
        </div>

        {/* Moisture Readings Summary — water only */}
        {isWaterDamageClaim(claimType) && (
        <div
          className={cn(
            "p-6 rounded-lg border",
            "bg-white dark:bg-slate-800/30 border-neutral-200 dark:border-slate-700/50",
          )}
        >
          <h3
            className={cn(
              "text-lg font-semibold mb-4 flex items-center gap-2",
              "text-neutral-900 dark:text-white",
            )}
          >
            <Droplets className="w-5 h-5" />
            Moisture Readings ({moistureReadings.length})
          </h3>
          <div className="space-y-2">
            {moistureReadings.map((reading) => (
              <div
                key={reading.id}
                className={cn(
                  "flex items-center justify-between p-3 rounded-lg text-sm",
                  "bg-neutral-100 dark:bg-slate-900/50",
                )}
              >
                <div className="flex items-center gap-4">
                  <span
                    className={cn(
                      "font-medium",
                      "text-neutral-900 dark:text-white",
                    )}
                  >
                    {reading.location}
                  </span>
                  <span className={cn("text-neutral-600 dark:text-slate-400")}>
                    {reading.surfaceType}
                  </span>
                  <span
                    className={cn(
                      "font-semibold",
                      "text-brand-harbour-600 dark:text-brand-harbour-400",
                    )}
                  >
                    {reading.moistureLevel}%
                  </span>
                  <span className={cn("text-neutral-600 dark:text-slate-400")}>
                    {reading.depth}
                  </span>
                </div>
              </div>
            ))}
            {classificationPreview && (
              <div className="mt-4 p-3 bg-brand-harbour-500/10 border border-brand-harbour-500/30 rounded-lg">
                <p
                  className={cn("text-sm", "text-brand-harbour-700 dark:text-brand-harbour-400")}
                >
                  <strong>Average Moisture:</strong>{" "}
                  {classificationPreview.avgMoisture.toFixed(1)}%
                </p>
              </div>
            )}
          </div>
        </div>
        )}

        {/* Affected Areas Summary */}
        <div
          className={cn(
            "p-6 rounded-lg border",
            "bg-white dark:bg-slate-800/30 border-neutral-200 dark:border-slate-700/50",
          )}
        >
          <h3
            className={cn(
              "text-lg font-semibold mb-4 flex items-center gap-2",
              "text-neutral-900 dark:text-white",
            )}
          >
            <MapPin className="w-5 h-5" />
            Affected Areas ({affectedAreas.length})
          </h3>
          <div className="space-y-3">
            {affectedAreas.map((area) => (
              <div
                key={area.id}
                className={cn(
                  "p-4 rounded-lg",
                  "bg-neutral-100 dark:bg-slate-900/50",
                )}
              >
                <div className="flex items-start justify-between mb-2">
                  <div className="flex-1">
                    <div className="flex items-center gap-3 mb-2">
                      <span
                        className={cn(
                          "font-medium text-base",
                          "text-neutral-900 dark:text-white",
                        )}
                      >
                        {area.roomZoneId}
                      </span>
                      <span
                        className={cn(
                          "text-xs px-2 py-1 rounded",
                          "bg-brand-harbour-100 dark:bg-brand-harbour-500/20 text-brand-harbour-700 dark:text-brand-harbour-400",
                        )}
                      >
                        {area.affectedSquareFootage.toFixed(2)} m²
                      </span>
                      <span
                        className={cn(
                          "text-xs",
                          "text-neutral-600 dark:text-slate-400",
                        )}
                      >
                        {area.length > 0 && area.width > 0
                          ? `${area.length}m × ${area.width}m × ${area.height}m`
                          : "Dimensions need re-entry"}
                      </span>
                    </div>
                    <div className="flex items-center gap-2 flex-wrap mb-2">
                      <span
                        className={cn(
                          "text-xs",
                          "text-neutral-600 dark:text-slate-400",
                        )}
                      >
                        Materials:
                      </span>
                      {area.materials.map((material, idx) => (
                        <span
                          key={idx}
                          className={cn(
                            "text-xs px-2 py-0.5 rounded",
                            "bg-neutral-200 dark:bg-slate-800 text-neutral-800 dark:text-slate-300",
                          )}
                        >
                          {material}
                        </span>
                      ))}
                      {area.materials.length === 0 && <span>Needs re-entry</span>}
                    </div>
                    <div
                      className={cn(
                        "flex items-center gap-4 text-xs",
                        "text-neutral-600 dark:text-slate-400",
                      )}
                    >
                      <span>
                        Water Source:{" "}
                        <span
                          className={cn("text-brand-harbour-600 dark:text-brand-harbour-400")}
                        >
                          {area.waterSource}
                        </span>
                      </span>
                      <span>Time Since Loss: {area.timeSinceLoss == null ? "Unknown" : `${area.timeSinceLoss} hrs`}</span>
                    </div>
                  </div>
                </div>
              </div>
            ))}
            {classificationPreview && (
              <div className="mt-4 p-3 bg-brand-harbour-500/10 border border-brand-harbour-500/30 rounded-lg">
                <p
                  className={cn("text-sm", "text-brand-harbour-700 dark:text-brand-harbour-400")}
                >
                  <strong>Total Affected Area:</strong>{" "}
                  {classificationPreview.totalArea.toFixed(2)} m²
                </p>
              </div>
            )}
          </div>
        </div>

        {/* Expected Classification Preview */}
        {classificationPreview && (
          <div className="p-6 rounded-lg border-2 border-brand-harbour-500/50 bg-brand-navy">
            <h3
              className={cn(
                "text-lg font-semibold mb-4 flex items-center gap-2",
                "text-neutral-900 dark:text-white",
              )}
            >
              <Sparkles className="w-5 h-5 text-brand-harbour-400" />
              Expected Auto-Classification Preview
            </h3>
            <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
              <div
                className={cn(
                  "p-4 rounded-lg",
                  "bg-neutral-100 dark:bg-slate-900/50",
                )}
              >
                <span
                  className={cn(
                    "text-sm",
                    "text-neutral-600 dark:text-slate-400",
                  )}
                >
                  Water Category
                </span>
                <p
                  className={cn(
                    "text-2xl font-bold mt-1",
                    "text-brand-harbour-600 dark:text-brand-harbour-400",
                  )}
                >
                  Category {classificationPreview.category}
                </p>
                <p
                  className={cn(
                    "text-xs mt-1",
                    "text-neutral-600 dark:text-slate-400",
                  )}
                >
                  {classificationPreview.category === "3"
                    ? "Black Water (Contaminated)"
                    : classificationPreview.category === "2"
                      ? "Grey Water (Significant Contamination)"
                      : "Clean Water (Sanitary Source)"}
                </p>
              </div>
              <div
                className={cn(
                  "p-4 rounded-lg",
                  "bg-neutral-100 dark:bg-slate-900/50",
                )}
              >
                <span
                  className={cn(
                    "text-sm",
                    "text-neutral-600 dark:text-slate-400",
                  )}
                >
                  Water Class
                </span>
                <p
                  className={cn(
                    "text-2xl font-bold mt-1",
                    "text-brand-harbour-600 dark:text-brand-harbour-400",
                  )}
                >
                  Class {classificationPreview.class}
                </p>
                <p
                  className={cn(
                    "text-xs mt-1",
                    "text-neutral-600 dark:text-slate-400",
                  )}
                >
                  {classificationPreview.class === "4"
                    ? "Bound Water / Deep Saturation"
                    : classificationPreview.class === "3"
                      ? "Large Area Affected"
                      : classificationPreview.class === "2"
                        ? "Medium Area Affected"
                        : "Least Water / Small Area"}
                </p>
              </div>
            </div>
            <div className="mt-4 p-3 bg-amber-500/10 border border-amber-500/30 rounded-lg">
              <p
                className={cn("text-sm", "text-amber-800 dark:text-amber-400")}
              >
                <strong>Note:</strong> This is a preview based on your entered
                data. The system will perform final classification after
                submission using IICRC S500 standards.
              </p>
            </div>
          </div>
        )}

        {/* Scope Items Summary */}
        <div
          className={cn(
            "p-6 rounded-lg border",
            "bg-white dark:bg-slate-800/30 border-neutral-200 dark:border-slate-700/50",
          )}
        >
          <h3
            className={cn(
              "text-lg font-semibold mb-4 flex items-center gap-2",
              "text-neutral-900 dark:text-white",
            )}
          >
            <ClipboardCheck className="w-5 h-5 text-brand-harbour-400" />
            Selected Scope Items ({selectedScopeItems.size})
          </h3>
          <div className="grid grid-cols-1 md:grid-cols-2 gap-2">
            {Array.from(selectedScopeItems).map((itemId) => {
              const item = SCOPE_ITEM_TYPES.find((i) => i.id === itemId);
              return item ? (
                <div
                  key={itemId}
                  className={cn(
                    "flex items-center gap-2 p-2 rounded-lg text-sm",
                    "bg-neutral-100 dark:bg-slate-900/50",
                  )}
                >
                  <CheckCircle className="w-4 h-4 text-brand-harbour-400" />
                  <span className={cn("text-neutral-900 dark:text-white")}>
                    {item.label}
                  </span>
                </div>
              ) : null;
            })}
          </div>
          <p
            className={cn(
              "text-xs mt-4",
              "text-neutral-600 dark:text-slate-400",
            )}
          >
            Additional scope items will be automatically determined by the
            system based on the final classification.
          </p>
        </div>

        {/* Visual Moisture Mapping Summary */}
        {moistureReadings.length > 0 && moistureMapPoints.length > 0 && (
          <div
            className={cn(
              "p-6 rounded-lg border",
              "bg-white dark:bg-slate-800/30 border-neutral-200 dark:border-slate-700/50",
            )}
          >
            <h3
              className={cn(
                "text-lg font-semibold mb-4 flex items-center gap-2",
                "text-neutral-900 dark:text-white",
              )}
            >
              <Map className="w-5 h-5 text-brand-harbour-400" />
              Visual Moisture Mapping
            </h3>
            <MoistureMappingCanvas
              readings={moistureReadings.filter(isOnMap).map((r) => ({
                id: r.id,
                location: r.location,
                surfaceType: r.surfaceType,
                moistureLevel: r.moistureLevel,
                depth: r.depth,
                notes: null,
                unit: r.unit,
              }))}
              references={moistureReferences}
              initialPoints={moistureMapPoints}
              initialBackgroundImage={floorPlanImageUrl}
              readonly={true}
            />
          </div>
        )}

        {/* Photos Summary */}
        {photos.length > 0 && (
          <div
            className={cn(
              "p-6 rounded-lg border",
              "bg-white dark:bg-slate-800/30 border-neutral-200 dark:border-slate-700/50",
            )}
          >
            <h3
              className={cn(
                "text-lg font-semibold mb-4 flex items-center gap-2",
                "text-neutral-900 dark:text-white",
              )}
            >
              <Camera className="w-5 h-5" />
              Photos ({photos.length})
            </h3>
            <div className="grid grid-cols-2 md:grid-cols-4 gap-4">
              {photos.map((photo, index) => (
                <div key={photo.id || index} className="relative">
                  {photo.uploading ? (
                    <div
                      className={cn(
                        "w-full h-32 rounded-lg border-2 flex items-center justify-center",
                        "border-neutral-300 dark:border-slate-600 bg-neutral-100 dark:bg-slate-900/50",
                      )}
                    >
                      <Loader2 className="w-6 h-6 animate-spin text-brand-harbour-500" />
                    </div>
                  ) : (
                    <img
                      src={
                        photo.url ||
                        (photo.file ? URL.createObjectURL(photo.file) : "")
                      }
                      alt={`Photo ${index + 1}`}
                      className={cn(
                        "w-full h-32 object-cover rounded-lg border-2",
                        "border-neutral-300 dark:border-slate-600",
                      )}
                    />
                  )}
                </div>
              ))}
            </div>
          </div>
        )}

        {/* Action Buttons */}
        <div className="flex justify-end gap-4 pt-4 border-t border-slate-700">
          <button
            type="button"
            onClick={() => setShowReview(false)}
            className={cn(
              "px-6 py-2 rounded-lg transition-all duration-200 hover:scale-[1.02] active:scale-[0.98] shadow-sm hover:shadow-md",
              "border border-neutral-300 dark:border-slate-600 hover:bg-neutral-100 dark:hover:bg-slate-700/50 hover:border-neutral-400 dark:hover:border-slate-500",
              "text-neutral-900 dark:text-white",
            )}
          >
            Back to Edit
          </button>
          <button
            type="button"
            onClick={handleSubmit}
            disabled={saving || deletingPhotoId !== null}
            className="flex items-center gap-2 px-6 py-2 bg-brand-navy rounded-lg font-medium hover:shadow-lg hover:scale-[1.02] active:scale-[0.98] transition-all duration-200 disabled:opacity-50 disabled:cursor-not-allowed disabled:hover:scale-100 disabled:hover:shadow-none text-white group"
          >
            {saving ? (
              <>
                <Loader2 className="w-4 h-4 animate-spin" />
                <span>Submitting...</span>
              </>
            ) : (
              <>
                <Sparkles className="w-4 h-4 transition-transform duration-200 group-hover:scale-110 group-hover:rotate-12" />
                <span>Submit inspection</span>
                <ArrowRight className="w-4 h-4 transition-transform duration-200 group-hover:translate-x-1" />
              </>
            )}
          </button>
        </div>
      </div>
    );
  }

  return (
    <div
      className={cn(
        "max-w-8xl mx-auto space-y-6",
        "text-neutral-900 dark:text-neutral-100",
      )}
    >
      {/* Header */}
      <div className="mb-6 flex items-start justify-between">
        <div>
          <h2
            className={cn(
              "text-2xl font-semibold mb-2",
              "text-neutral-900 dark:text-white",
            )}
          >
            NIR Technician Input Form
          </h2>
          <p className={cn("text-neutral-600 dark:text-slate-400")}>
            Measure and observe only. The system will automatically interpret
            and classify.
          </p>
        </div>
        <button
          type="button"
          onClick={async () => {
            if (
              !hasUnlimitedQuickFill &&
              (quickFillCredits === null || quickFillCredits <= 0)
            ) {
              toast.error(
                "No Quick Fill credits remaining. Upgrade to unlock unlimited Quick Fill access.",
              );
              return;
            }

            if (!hasUnlimitedQuickFill) {
              setLoadingCredits(true);
              try {
                const response = await fetch("/api/user/quick-fill-credits", {
                  method: "POST",
                });

                if (response.ok) {
                  const data = await response.json();
                  setQuickFillCredits(data.creditsRemaining);
                  setShowQuickFillModal(true);
                } else {
                  const error = await response.json();
                  if (error.requiresUpgrade) {
                    toast.error(
                      "No Quick Fill credits remaining. Upgrade to unlock unlimited Quick Fill access.",
                    );
                  } else {
                    toast.error(
                      error.error || "Failed to use Quick Fill credit",
                    );
                  }
                }
              } catch {
                toast.error("Failed to check Quick Fill credits");
              } finally {
                setLoadingCredits(false);
              }
            } else {
              setShowQuickFillModal(true);
            }
          }}
          disabled={
            loadingCredits ||
            (!hasUnlimitedQuickFill &&
              (quickFillCredits === null || quickFillCredits <= 0))
          }
          className={cn(
            "flex items-center gap-2 px-4 py-2 rounded-lg font-medium transition-all",
            "bg-brand-navy",
            "text-white shadow-lg hover:shadow-xl disabled:opacity-50 disabled:cursor-not-allowed",
            "hover:scale-[1.02] active:scale-[0.98]",
          )}
        >
          {loadingCredits ? (
            <Loader2 className="w-4 h-4 animate-spin" />
          ) : (
            <Zap className="w-4 h-4" />
          )}
          <span>
            {hasUnlimitedQuickFill
              ? "Quick Fill"
              : quickFillCredits !== null && quickFillCredits > 0
                ? `Quick Fill (${quickFillCredits})`
                : "No Credits"}
          </span>
        </button>
      </div>

      {/* Claim type — IICRC standard governing this job (RA-1029 P1 #7) */}
      <ClaimTypePicker
        value={claimType}
        onChange={(v) => {
          setClaimType(v);
          // Clear any prior validation error on selection.
          if (validationErrors.claimType) {
            setValidationErrors((prev) => {
              const { claimType: _omit, ...rest } = prev;
              return rest;
            });
          }
        }}
        error={validationErrors.claimType}
        disabled={!!inspectionId || creatingInspection}
      />
      {draftLoadError && !inspectionId && (
        <div role="alert" className="rounded-lg border border-amber-400 p-3 text-sm">
          <p>{draftLoadError}</p>
        </div>
      )}
      {creationRecovery !== "idle" && !inspectionId && (
        <div role="alert" className="rounded-lg border border-amber-400 p-3 text-sm">
          <p>{creationRecovery === "checking"
            ? "Checking whether this inspection was saved..."
            : creationRecovery === "retryable"
              ? "No saved request was found. Review the details and retry the same protected attempt."
              : creationRecovery === "legacy_missing"
                ? "An older inspection attempt could not be verified. Check existing jobs before starting a new draft."
              : "Inspection creation is unconfirmed. Check its status before starting another job."}</p>
          <button type="button" onClick={() => setRecoveryCheck((value) => value + 1)}
            className="mt-2 underline">
            Check status
          </button>
          {creationRecovery === "legacy_missing" && (
            <button type="button" onClick={dismissUnverifiedLegacyAttempt} className="ml-3 underline">
              I checked jobs; start fresh
            </button>
          )}
        </div>
      )}
      {claimType && !inspectionId && (
        <p className="text-sm text-neutral-600 dark:text-slate-400">
          Save Draft or upload a floor plan to create the inspection before
          completing its assessment.
        </p>
      )}

      {/* Claim-type assessment panel (S520 / S540 / S700 / S500) — RA-1029 */}
      {inspectionId && claimType && (
        <div
          className={cn(
            "p-6 rounded-lg border",
            "bg-white dark:bg-slate-800/30 border-neutral-200 dark:border-slate-700/50",
          )}
        >
          <h3
            className={cn(
              "text-lg font-semibold mb-4 flex items-center gap-2",
              "text-neutral-900 dark:text-white",
            )}
          >
            <Shield className="w-5 h-5" />
            Claim-type evidence
          </h3>
          <NIRClaimAssessmentPanel
            ref={claimAssessmentRef}
            inspectionId={inspectionId}
            lockedClaimType={claimType}
            assessmentSeed={claimAssessmentSeed}
            complianceSeed={complianceAssessmentSeed}
            // RA-7709: a Category / Class pick in the panel is the
            // technician's choice, shown in the preview and saved as such.
            onWaterClassificationSaved={setManualClassification}
          />
          <p className="text-xs text-muted-foreground mt-3">
            Claim-type and compliance fields save when you save a draft, review,
            or submit.
          </p>
        </div>
      )}

      {/* Property Information */}
      <div
        className={cn(
          "p-6 rounded-lg border",
          "bg-white dark:bg-slate-800/30 border-neutral-200 dark:border-slate-700/50",
        )}
      >
        <h3
          className={cn(
            "text-lg font-semibold mb-4 flex items-center gap-2",
            "text-neutral-900 dark:text-white",
          )}
        >
          <MapPin className="w-5 h-5" />
          Property Information
        </h3>

        <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
          <div>
            <label
              className={cn(
                "block text-sm font-medium mb-1",
                "text-neutral-700 dark:text-slate-300",
              )}
            >
              Property Address <span className="text-destructive">*</span>
            </label>
            <input
              type="text"
              required
              disabled={creatingInspection}
              value={propertyAddress}
              onChange={(e) => setPropertyAddress(e.target.value)}
              className={cn(
                "w-full px-4 py-2 rounded-lg focus:outline-none focus:border-brand-harbour-500",
                "bg-neutral-50 dark:bg-slate-700/50 border border-neutral-300 dark:border-slate-600",
                "text-neutral-900 dark:text-white placeholder-neutral-500 dark:placeholder-slate-400",
              )}
              placeholder="Full property address"
            />
            {isNativeIOS && (
              <button
                type="button"
                onClick={handleUseCurrentLocation}
                disabled={locating || creatingInspection}
                className={cn(
                  "mt-2 inline-flex items-center gap-2 px-3 py-1.5 rounded-md text-xs",
                  "bg-brand-harbour-600 hover:bg-brand-harbour-700 text-white transition-colors",
                  "disabled:opacity-50 disabled:cursor-not-allowed",
                )}
              >
                {locating ? (
                  <Loader2 className="w-3.5 h-3.5 animate-spin" />
                ) : (
                  <Locate className="w-3.5 h-3.5" />
                )}
                {locating ? "Locating…" : "Use my current location"}
              </button>
            )}
            {validationErrors.propertyAddress && (
              <p className="text-destructive text-xs mt-1">
                {validationErrors.propertyAddress}
              </p>
            )}
          </div>

          <div>
            <label
              htmlFor="nir-property-postcode"
              className={cn(
                "block text-sm font-medium mb-1",
                "text-neutral-700 dark:text-slate-300",
              )}
            >
              Postcode <span className="text-destructive">*</span>
            </label>
            <input
              id="nir-property-postcode"
              type="text"
              required
              disabled={creatingInspection}
              maxLength={4}
              value={propertyPostcode}
              onChange={(e) =>
                setPropertyPostcode(e.target.value.replace(/\D/g, ""))
              }
              className={cn(
                "w-full px-4 py-2 rounded-lg focus:outline-none focus:border-brand-harbour-500",
                "bg-neutral-50 dark:bg-slate-700/50 border border-neutral-300 dark:border-slate-600",
                "text-neutral-900 dark:text-white placeholder-neutral-500 dark:placeholder-slate-400",
              )}
              placeholder="0000"
            />
            {validationErrors.propertyPostcode && (
              <p className="text-destructive text-xs mt-1">
                {validationErrors.propertyPostcode}
              </p>
            )}
          </div>

          <div>
            <label
              htmlFor="nir-inspection-date"
              className="block text-sm font-medium mb-1 text-neutral-700 dark:text-slate-300"
            >
              Site attendance date
            </label>
            <input
              id="nir-inspection-date"
              type="date"
              disabled={creatingInspection}
              value={inspectionDate}
              onChange={(e) => setInspectionDate(e.target.value)}
              className={cn(
                "w-full px-4 py-2 rounded-lg border bg-neutral-50 text-neutral-900 dark:bg-slate-700/50 dark:text-white",
                validationErrors.inspectionDate
                  ? "border-destructive dark:border-destructive"
                  : "border-neutral-300 dark:border-slate-600",
              )}
            />
            <p className="mt-1 text-xs text-neutral-600 dark:text-slate-400">
              Required before submission. Save a draft without a date if attendance is not confirmed yet.
            </p>
            {validationErrors.inspectionDate && (
              <p className="text-destructive text-xs mt-1">
                {validationErrors.inspectionDate}
              </p>
            )}
          </div>

          <div className="md:col-span-2">
            <label
              className={cn(
                "block text-sm font-medium mb-1",
                "text-neutral-700 dark:text-slate-300",
              )}
            >
              Technician Name
            </label>
            <input
              type="text"
              disabled={creatingInspection}
              value={technicianName}
              onChange={(e) => setTechnicianName(e.target.value)}
              className={cn(
                "w-full px-4 py-2 rounded-lg focus:outline-none focus:border-brand-harbour-500",
                "bg-neutral-50 dark:bg-slate-700/50 border border-neutral-300 dark:border-slate-600",
                "text-neutral-900 dark:text-white placeholder-neutral-500 dark:placeholder-slate-400",
              )}
              placeholder="Your name"
            />
          </div>
        </div>
      </div>

      {/* Environmental Data */}
      <div
        className={cn(
          "p-6 rounded-lg border",
          "bg-white dark:bg-slate-800/30 border-neutral-200 dark:border-slate-700/50",
        )}
      >
        <h3
          className={cn(
            "text-lg font-semibold mb-4 flex items-center gap-2",
            "text-neutral-900 dark:text-white",
          )}
        >
          <Thermometer className="w-5 h-5" />
          Environmental Data
        </h3>

        <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-4 gap-4">
          <div>
            <label
              className={cn(
                "block text-sm font-medium mb-1",
                "text-neutral-700 dark:text-slate-300",
              )}
            >
              Ambient Temperature (°C)
            </label>
            <input
              type="number"
              min="-20"
              max="55"
              value={environmentalData.ambientTemperature ?? ""}
              onChange={(e) =>
                setEnvironmentalData((prev) => ({
                  ...prev,
                  ambientTemperature:
                    e.target.value === "" ? null : Number(e.target.value),
                }))
              }
              className={cn(
                "w-full px-4 py-2 rounded-lg focus:outline-none focus:border-brand-harbour-500",
                "bg-neutral-50 dark:bg-slate-700/50 border border-neutral-300 dark:border-slate-600",
                "text-neutral-900 dark:text-white placeholder-neutral-500 dark:placeholder-slate-400",
              )}
            />
            {validationErrors.temperature && (
              <p className="text-destructive text-xs mt-1">
                {validationErrors.temperature}
              </p>
            )}
          </div>

          <div>
            <label
              className={cn(
                "block text-sm font-medium mb-1",
                "text-neutral-700 dark:text-slate-300",
              )}
            >
              Humidity Level (%)
            </label>
            <input
              type="number"
              min="0"
              max="100"
              value={environmentalData.humidityLevel ?? ""}
              onChange={(e) =>
                setEnvironmentalData((prev) => ({
                  ...prev,
                  humidityLevel:
                    e.target.value === "" ? null : Number(e.target.value),
                }))
              }
              className={cn(
                "w-full px-4 py-2 rounded-lg focus:outline-none focus:border-brand-harbour-500",
                "bg-neutral-50 dark:bg-slate-700/50 border border-neutral-300 dark:border-slate-600",
                "text-neutral-900 dark:text-white placeholder-neutral-500 dark:placeholder-slate-400",
              )}
            />
            {validationErrors.humidity && (
              <p className="text-destructive text-xs mt-1">
                {validationErrors.humidity}
              </p>
            )}
          </div>

          <div>
            <label
              className={cn(
                "block text-sm font-medium mb-1",
                "text-neutral-700 dark:text-slate-300",
              )}
            >
              Dew Point (°C)
            </label>
            <input
              type="number"
              value={environmentalData.dewPoint?.toFixed(1) ?? ""}
              disabled
              className={cn(
                "w-full px-4 py-2 rounded-lg cursor-not-allowed",
                "bg-neutral-100 dark:bg-slate-700/30 border border-neutral-200 dark:border-slate-600",
                "text-neutral-500 dark:text-slate-400",
              )}
            />
            <p
              className={cn(
                "text-xs mt-1",
                "text-neutral-600 dark:text-slate-400",
              )}
            >
              Auto-calculated
            </p>
          </div>

          <div className="flex items-end">
            <label
              className={cn(
                "flex items-center gap-2 text-sm font-medium",
                "text-neutral-700 dark:text-slate-300",
              )}
            >
              <input
                type="checkbox"
                checked={environmentalData.airCirculation}
                onChange={(e) =>
                  setEnvironmentalData((prev) => ({
                    ...prev,
                    airCirculation: e.target.checked,
                  }))
                }
                className={cn(
                  "w-4 h-4 rounded border text-brand-harbour-500 focus:ring-brand-harbour-500",
                  "border-neutral-300 dark:border-slate-600 bg-white dark:bg-slate-700",
                )}
              />
              Air Circulation
            </label>
          </div>
        </div>
      </div>

      {/* Moisture Readings + map — S500 water only (RA-1029) */}
      {isWaterDamageClaim(claimType) && (
        <>
      <div
        className={cn(
          "p-6 rounded-lg border",
          "bg-white dark:bg-slate-800/30 border-neutral-200 dark:border-slate-700/50",
        )}
      >
        <h3
          className={cn(
            "text-lg font-semibold mb-4 flex items-center gap-2",
            "text-neutral-900 dark:text-white",
          )}
        >
          <Droplets className="w-5 h-5" />
          Moisture Readings{" "}
          <span className="text-destructive">*</span>
        </h3>

        {validationErrors.moistureReadings && (
          <div className="mb-4 p-3 bg-red-500/10 border border-red-500/30 rounded-lg">
            <p className={cn("text-sm", "text-destructive")}>
              {validationErrors.moistureReadings}
            </p>
          </div>
        )}

        {/* Add New Moisture Reading */}
        <div
          className={cn(
            "grid grid-cols-1 md:grid-cols-5 gap-4 mb-4 p-4 rounded-lg",
            "bg-neutral-100 dark:bg-slate-900/50",
          )}
        >
          <div>
            <label
              className={cn(
                "block text-xs font-medium mb-1",
                "text-neutral-600 dark:text-slate-400",
              )}
            >
              Location
            </label>
            <input
              type="text"
              value={newMoistureReading.location}
              onChange={(e) =>
                setNewMoistureReading((prev) => ({
                  ...prev,
                  location: e.target.value,
                }))
              }
              className={cn(
                "w-full px-3 py-2 rounded-lg focus:outline-none focus:border-brand-harbour-500 text-sm",
                "bg-neutral-50 dark:bg-slate-700/50 border border-neutral-300 dark:border-slate-600",
                "text-neutral-900 dark:text-white placeholder-neutral-500 dark:placeholder-slate-400",
              )}
              placeholder="Room/Zone"
            />
          </div>

          <div>
            <label
              className={cn(
                "block text-xs font-medium mb-1",
                "text-neutral-600 dark:text-slate-400",
              )}
            >
              Surface Type
            </label>
            <select
              value={newMoistureReading.surfaceType}
              onChange={(e) =>
                setNewMoistureReading((prev) => ({
                  ...prev,
                  surfaceType: e.target.value,
                }))
              }
              className={cn(
                "w-full px-3 py-2 rounded-lg focus:outline-none focus:border-brand-harbour-500 text-sm",
                "bg-neutral-50 dark:bg-slate-700/50 border border-neutral-300 dark:border-slate-600",
                "text-neutral-900 dark:text-white placeholder-neutral-500 dark:placeholder-slate-400",
              )}
            >
              {SURFACE_TYPES.map((type) => (
                <option key={type} value={type}>
                  {type}
                </option>
              ))}
            </select>
          </div>

          <div>
            <label
              className={cn(
                "block text-xs font-medium mb-1",
                "text-neutral-600 dark:text-slate-400",
              )}
            >
              Moisture (%)
            </label>
            <input
              type="number"
              min="0"
              max="100"
              step="0.1"
              value={newMoistureReading.moistureLevel}
              onChange={(e) =>
                setNewMoistureReading((prev) => ({
                  ...prev,
                  moistureLevel: parseFloat(e.target.value) || 0,
                }))
              }
              className={cn(
                "w-full px-3 py-2 rounded-lg focus:outline-none focus:border-brand-harbour-500 text-sm",
                "bg-neutral-50 dark:bg-slate-700/50 border border-neutral-300 dark:border-slate-600",
                "text-neutral-900 dark:text-white placeholder-neutral-500 dark:placeholder-slate-400",
              )}
            />
          </div>

          <div>
            <label
              className={cn(
                "block text-xs font-medium mb-1",
                "text-neutral-600 dark:text-slate-400",
              )}
            >
              Depth
            </label>
            <select
              value={newMoistureReading.depth}
              onChange={(e) =>
                setNewMoistureReading((prev) => ({
                  ...prev,
                  depth: e.target.value as "Surface" | "Subsurface",
                }))
              }
              className={cn(
                "w-full px-3 py-2 rounded-lg focus:outline-none focus:border-brand-harbour-500 text-sm",
                "bg-neutral-50 dark:bg-slate-700/50 border border-neutral-300 dark:border-slate-600",
                "text-neutral-900 dark:text-white placeholder-neutral-500 dark:placeholder-slate-400",
              )}
            >
              <option value="Surface">Surface</option>
              <option value="Subsurface">Subsurface</option>
            </select>
          </div>

          <div className="flex items-end">
            <button
              type="button"
              onClick={handleAddMoistureReading}
              className="w-full px-4 py-2 bg-brand-navy text-white rounded-lg transition-all duration-200 flex items-center justify-center gap-2 shadow-md hover:shadow-lg hover:scale-[1.02] active:scale-[0.98] group"
            >
              <Plus className="w-4 h-4 transition-transform duration-200 group-hover:rotate-90 group-hover:scale-110" />
              <span className="font-medium">Add Reading</span>
            </button>
          </div>
        </div>

        {/* Existing Moisture Readings */}
        {moistureReadings.length > 0 && (
          <div className="space-y-2">
            {moistureReadings.map((reading) => (
              <div
                key={reading.id}
                className={cn(
                  "flex items-center justify-between p-3 rounded-lg text-sm",
                  "bg-neutral-100 dark:bg-slate-900/50",
                )}
              >
                <div className="flex items-center gap-4">
                  <span
                    className={cn(
                      "font-medium",
                      "text-neutral-900 dark:text-white",
                    )}
                  >
                    {reading.location}
                  </span>
                  <span className={cn("text-neutral-600 dark:text-slate-400")}>
                    {reading.surfaceType}
                  </span>
                  <span
                    className={cn(
                      "font-semibold",
                      "text-brand-harbour-600 dark:text-brand-harbour-400",
                    )}
                  >
                    {reading.moistureLevel}%
                  </span>
                  <span className={cn("text-neutral-600 dark:text-slate-400")}>
                    {reading.depth}
                  </span>
                </div>
                <button
                  type="button"
                  onClick={() => handleRemoveMoistureReading(reading.id)}
                  className={cn(
                    "p-1.5 rounded-md transition-all duration-200 hover:scale-110 active:scale-95 group",
                    "text-red-600 dark:text-red-400 hover:text-red-700 dark:hover:text-red-300 hover:bg-red-500/10",
                  )}
                  title="Remove reading"
                >
                  <Trash2 className="w-4 h-4 transition-transform duration-200 group-hover:rotate-12" />
                </button>
              </div>
            ))}
          </div>
        )}
      </div>

      {/* Visual Moisture Mapping (Floor Plan Overlay) */}
      {moistureReadings.length > 0 && (
        <div
          className={cn(
            "p-6 rounded-lg border",
            "bg-white dark:bg-slate-800/30 border-neutral-200 dark:border-slate-700/50",
          )}
        >
          <h3
            className={cn(
              "text-lg font-semibold mb-4 flex items-center gap-2",
              "text-neutral-900 dark:text-white",
            )}
          >
            <Map className="w-5 h-5 text-brand-harbour-400" />
            Visual Moisture Mapping (Floor Plan Overlay)
          </h3>
          <p
            className={cn(
              "text-sm mb-4",
              "text-neutral-600 dark:text-slate-400",
            )}
          >
            Upload a floor plan image and place your moisture readings on the
            map to visualize the affected areas.
            {!inspectionId &&
              (!propertyAddress.trim() || !propertyPostcode.trim()) && (
                <span className="block mt-2 text-amber-400 text-xs">
                  Select a claim type and enter property address and postcode,
                  then Save Draft or upload a floor plan to create the inspection.
                </span>
              )}
            {inspectionId && (
              <span className="block mt-2 text-success text-xs">
                Inspection ready. You can upload floor plan and photos.
              </span>
            )}
          </p>

          <MoistureMappingCanvas
            readings={moistureReadings.filter(isOnMap).map((r) => ({
              id: r.id,
              location: r.location,
              surfaceType: r.surfaceType,
              moistureLevel: r.moistureLevel,
              depth: r.depth,
              notes: null,
              unit: r.unit,
            }))}
            references={moistureReferences}
            initialPoints={moistureMapPoints}
            initialBackgroundImage={floorPlanImageUrl}
            onPointsChange={(points) => {
              setMoistureMapPoints(points);
            }}
            onBackgroundImageChange={(url) => {
              setFloorPlanImageUrl(url);
            }}
            onImageUpload={async (file) => {
              // Auto-create inspection if it doesn't exist
              let currentInspectionId = inspectionId;
              if (!currentInspectionId) {
                if (!propertyAddress.trim() || !propertyPostcode.trim()) {
                  toast.error(
                    "Please enter property address and postcode first",
                  );
                  throw new Error("Property info required");
                }

                currentInspectionId = await ensureInspectionExists(false);
                if (!currentInspectionId) {
                  throw new Error("No inspection ID");
                }
              }

              const formData = new FormData();
              formData.append("file", file);
              formData.append("type", "floor-plan");

              const response = await fetch(
                `/api/inspections/${currentInspectionId}/floor-plan`,
                {
                  method: "POST",
                  body: formData,
                },
              );

              if (!response.ok) {
                const error = await response.json();
                throw new Error(apiErrorMessage(error) || "Failed to upload floor plan");
              }

              const data = await response.json();
              setFloorPlanImageUrl(data.imageUrl);
              return data.imageUrl;
            }}
          />
        </div>
      )}
        </>
      )}

      {/* Affected Areas */}
      <div
        className={cn(
          "p-6 rounded-lg border",
          "bg-white dark:bg-slate-800/30 border-neutral-200 dark:border-slate-700/50",
        )}
      >
        <h3
          className={cn(
            "text-lg font-semibold mb-4 flex items-center gap-2",
            "text-neutral-900 dark:text-white",
          )}
        >
          <MapPin className="w-5 h-5" />
          Affected Areas{" "}
          <span className="text-destructive">*</span>
        </h3>

        {validationErrors.affectedAreas && (
          <div className="mb-4 p-3 bg-red-500/10 border border-red-500/30 rounded-lg">
            <p className={cn("text-sm", "text-destructive")}>
              {validationErrors.affectedAreas}
            </p>
          </div>
        )}
        {linkedAreaConflict && (
          <p role="alert" className="mb-4 text-sm text-destructive">
            Each drawn room with linked moisture readings must match its own
            affected area. Review room links and make area names unique before
            submitting. Numbered and custom names must match in both places.
          </p>
        )}
        {unlinkedAreaAmbiguity && (
          <p role="alert" className="mb-4 text-sm text-destructive">
            A location-only moisture reading may refer to a renamed area.
            Review its location and the affected area name before submitting.
          </p>
        )}

        {/* Add New Affected Area */}
        <div
          className={cn(
            "space-y-4 mb-4 p-4 rounded-lg",
            "bg-neutral-100 dark:bg-slate-900/50",
          )}
        >
          {editingAffectedAreaId && (
            <p className="text-sm text-brand-harbour-700 dark:text-brand-harbour-300">
              Editing an existing area. Its ID and attached records stay with this area.
            </p>
          )}
          {/* Room Picker */}
          <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
            <div>
              <label
                className={cn(
                  "block text-xs font-medium mb-1",
                  "text-neutral-600 dark:text-slate-400",
                )}
              >
                Room Type{" "}
                <span className="text-destructive">*</span>
              </label>
              <select
                value={newAffectedArea.roomType}
                onChange={(e) =>
                  setNewAffectedArea((prev) => ({
                    ...prev,
                    roomType: e.target.value,
                    roomName: nextRoomName(
                      e.target.value,
                      affectedAreas.map((area) => area.roomZoneId),
                    ),
                  }))
                }
                className={cn(
                  "w-full px-3 py-2 rounded-lg focus:outline-none focus:border-brand-harbour-500 text-sm",
                  "bg-neutral-50 dark:bg-slate-700/50 border border-neutral-300 dark:border-slate-600",
                  "text-neutral-900 dark:text-white placeholder-neutral-500 dark:placeholder-slate-400",
                )}
              >
                {ROOM_TYPES.map((room) => (
                  <option key={room} value={room}>
                    {room}
                  </option>
                ))}
              </select>
            </div>

              <div>
                <label
                  className={cn(
                    "block text-xs font-medium mb-1",
                    "text-neutral-600 dark:text-slate-400",
                  )}
                >
                  Room name or number{" "}
                  {newAffectedArea.roomType === "Other" && (
                    <span className="text-destructive">*</span>
                  )}
                </label>
                <input
                  id="affected-area-room-name"
                  type="text"
                  value={newAffectedArea.roomName}
                  onChange={(e) =>
                    setNewAffectedArea((prev) => ({
                      ...prev,
                      roomName: e.target.value,
                    }))
                  }
                  maxLength={200}
                  className={cn(
                    "w-full px-3 py-2 rounded-lg focus:outline-none focus:border-brand-harbour-500 text-sm",
                    "bg-neutral-50 dark:bg-slate-700/50 border border-neutral-300 dark:border-slate-600",
                    "text-neutral-900 dark:text-white placeholder-neutral-500 dark:placeholder-slate-400",
                  )}
                  placeholder="e.g. 4 or Rear Lounge"
                />
                <p className="mt-1 text-xs text-muted-foreground">
                  Saved as: {formatRoomZoneLabel(newAffectedArea.roomType, newAffectedArea.roomName) || "Enter a room name"}
                </p>
              </div>
          </div>

          {editingAffectedAreaId && (
            <div>
              <label htmlFor="existing-area-note" className="block text-xs font-medium mb-1">
                Existing area note
              </label>
              <textarea
                id="existing-area-note"
                value={newAffectedArea.originalDescription ?? ""}
                onChange={(event) => setNewAffectedArea((prev) => ({
                  ...prev,
                  originalDescription: event.target.value || null,
                }))}
                maxLength={2000}
                rows={3}
                className="w-full rounded-lg border border-neutral-300 bg-neutral-50 px-3 py-2 text-sm dark:border-slate-600 dark:bg-slate-700/50"
              />
              <p className="mt-1 text-xs text-muted-foreground">
                This note stays with the area. If it is too long to fit with
                dimensions, shorten it here before updating.
              </p>
            </div>
          )}

          {/* Dimensions for Area Calculation */}
          <div className="grid grid-cols-1 md:grid-cols-4 gap-4">
            <div>
              <label
                className={cn(
                  "block text-xs font-medium mb-1",
                  "text-neutral-600 dark:text-slate-400",
                )}
              >
                Length (m){" "}
                <span className="text-destructive">*</span>
              </label>
              <input
                type="number"
                min="0"
                step="0.1"
                value={newAffectedArea.length}
                onChange={(e) =>
                  setNewAffectedArea((prev) => ({
                    ...prev,
                    length: parseFloat(e.target.value) || 0,
                  }))
                }
                className={cn(
                  "w-full px-3 py-2 rounded-lg focus:outline-none focus:border-brand-harbour-500 text-sm",
                  "bg-neutral-50 dark:bg-slate-700/50 border border-neutral-300 dark:border-slate-600",
                  "text-neutral-900 dark:text-white placeholder-neutral-500 dark:placeholder-slate-400",
                )}
                placeholder="0.0"
              />
            </div>

            <div>
              <label
                className={cn(
                  "block text-xs font-medium mb-1",
                  "text-neutral-600 dark:text-slate-400",
                )}
              >
                Width (m){" "}
                <span className="text-destructive">*</span>
              </label>
              <input
                type="number"
                min="0"
                step="0.1"
                value={newAffectedArea.width}
                onChange={(e) =>
                  setNewAffectedArea((prev) => ({
                    ...prev,
                    width: parseFloat(e.target.value) || 0,
                  }))
                }
                className={cn(
                  "w-full px-3 py-2 rounded-lg focus:outline-none focus:border-brand-harbour-500 text-sm",
                  "bg-neutral-50 dark:bg-slate-700/50 border border-neutral-300 dark:border-slate-600",
                  "text-neutral-900 dark:text-white placeholder-neutral-500 dark:placeholder-slate-400",
                )}
                placeholder="0.0"
              />
            </div>

            <div>
              <label
                className={cn(
                  "block text-xs font-medium mb-1",
                  "text-neutral-600 dark:text-slate-400",
                )}
              >
                Height (m)
              </label>
              <input
                type="number"
                min="0"
                step="0.1"
                value={newAffectedArea.height}
                onChange={(e) =>
                  setNewAffectedArea((prev) => ({
                    ...prev,
                    height: parseFloat(e.target.value) || 0,
                  }))
                }
                className={cn(
                  "w-full px-3 py-2 rounded-lg focus:outline-none focus:border-brand-harbour-500 text-sm",
                  "bg-neutral-50 dark:bg-slate-700/50 border border-neutral-300 dark:border-slate-600",
                  "text-neutral-900 dark:text-white placeholder-neutral-500 dark:placeholder-slate-400",
                )}
                placeholder="2.7"
              />
            </div>

            <div>
              <label
                className={cn(
                  "block text-xs font-medium mb-1",
                  "text-neutral-600 dark:text-slate-400",
                )}
              >
                Length × Width (m²)
              </label>
              <input
                type="number"
                value={newAffectedArea.affectedSquareFootage.toFixed(2)}
                disabled
                className={cn(
                  "w-full px-3 py-2 rounded-lg text-sm cursor-not-allowed",
                  "bg-neutral-100 dark:bg-slate-700/30 border border-neutral-200 dark:border-slate-600",
                  "text-neutral-500 dark:text-slate-400",
                )}
              />
              <p
                className={cn(
                  "text-xs mt-1",
                  "text-neutral-600 dark:text-slate-500",
                )}
              >
                Auto-calculated: Length × Width
              </p>
            </div>
          </div>

          {editingAffectedAreaId && (
            <label className="flex items-start gap-2 text-sm text-neutral-700 dark:text-slate-300">
              <input
                type="checkbox"
                checked={recalculateAffectedArea}
                onChange={(event) => setRecalculateAffectedArea(event.target.checked)}
              />
              <span>
                Replace the recorded affected area with length × width.
                Otherwise its current size stays unchanged.
              </span>
            </label>
          )}

          {/* Materials Selection */}
          <div>
            <label
              className={cn(
                "block text-xs font-medium mb-2",
                "text-neutral-700 dark:text-slate-400",
              )}
            >
              Affected Materials{" "}
              <span className="text-destructive">*</span>
            </label>
            <div className="grid grid-cols-2 md:grid-cols-4 gap-2">
              {MATERIAL_TYPES.map((material) => (
                <label
                  key={material}
                  className={cn(
                    "flex items-center gap-2 p-2 rounded-lg cursor-pointer transition-colors",
                    "bg-neutral-100 dark:bg-slate-800/50 hover:bg-neutral-200 dark:hover:bg-slate-700/50",
                  )}
                >
                  <input
                    type="checkbox"
                    checked={newAffectedArea.materials.includes(material)}
                    onChange={() => handleMaterialToggle(material)}
                    className={cn(
                      "w-4 h-4 rounded border text-brand-harbour-500 focus:ring-brand-harbour-500",
                      "border-neutral-300 dark:border-slate-600 bg-white dark:bg-slate-700",
                    )}
                  />
                  <span
                    className={cn(
                      "text-xs font-medium",
                      "text-neutral-900 dark:text-white",
                    )}
                  >
                    {material}
                  </span>
                </label>
              ))}
            </div>
            {newAffectedArea.materials.length > 0 && (
              <p className="text-xs text-brand-harbour-400 mt-2">
                Selected: {newAffectedArea.materials.join(", ")}
              </p>
            )}
          </div>

          {/* Water Source and Time */}
          <div className="grid grid-cols-1 md:grid-cols-3 gap-4">
            <div>
              <label
                className={cn(
                  "block text-xs font-medium mb-1",
                  "text-neutral-600 dark:text-slate-400",
                )}
              >
                Water Source
              </label>
              <select
                value={newAffectedArea.waterSource}
                onChange={(e) =>
                  setNewAffectedArea((prev) => ({
                    ...prev,
                    waterSource: e.target.value,
                  }))
                }
                className={cn(
                  "w-full px-3 py-2 rounded-lg focus:outline-none focus:border-brand-harbour-500 text-sm",
                  "bg-neutral-50 dark:bg-slate-700/50 border border-neutral-300 dark:border-slate-600",
                  "text-neutral-900 dark:text-white placeholder-neutral-500 dark:placeholder-slate-400",
                )}
              >
                {!WATER_SOURCES.includes(newAffectedArea.waterSource) && (
                  <option value={newAffectedArea.waterSource}>
                    {newAffectedArea.waterSource}
                  </option>
                )}
                {WATER_SOURCES.map((source) => (
                  <option key={source} value={source}>
                    {source}
                  </option>
                ))}
              </select>
            </div>

            <div>
              <label
                className={cn(
                  "block text-xs font-medium mb-1",
                  "text-neutral-600 dark:text-slate-400",
                )}
              >
                Time Since Loss (hrs)
              </label>
              <input
                type="number"
                min="0"
                step="0.1"
                value={newAffectedArea.timeSinceLoss ?? ""}
                onChange={(e) =>
                  setNewAffectedArea((prev) => ({
                    ...prev,
                    timeSinceLoss: e.target.value === "" ? null : parseFloat(e.target.value) || 0,
                  }))
                }
                className={cn(
                  "w-full px-3 py-2 rounded-lg focus:outline-none focus:border-brand-harbour-500 text-sm",
                  "bg-neutral-50 dark:bg-slate-700/50 border border-neutral-300 dark:border-slate-600",
                  "text-neutral-900 dark:text-white placeholder-neutral-500 dark:placeholder-slate-400",
                )}
              />
            </div>

            <div className="flex items-end">
              <button
                type="button"
                onClick={handleAddAffectedArea}
                className="w-full px-4 py-2 bg-brand-navy text-white rounded-lg transition-all duration-200 flex items-center justify-center gap-2 shadow-md hover:shadow-lg hover:scale-[1.02] active:scale-[0.98] group"
              >
                <Plus className="w-4 h-4 transition-transform duration-200 group-hover:rotate-90 group-hover:scale-110" />
                <span className="font-medium">{editingAffectedAreaId ? "Update Area" : "Add Area"}</span>
              </button>
              {editingAffectedAreaId && (
                <button
                  type="button"
                  onClick={handleCancelAffectedAreaEdit}
                  className="mt-2 w-full rounded border border-neutral-300 px-4 py-2 text-sm dark:border-slate-600"
                >
                  Cancel edit
                </button>
              )}
            </div>
          </div>
        </div>

        {/* Existing Affected Areas */}
        {affectedAreas.length > 0 && (
          <div className="space-y-2">
            {affectedAreas.map((area) => (
              <div
                key={area.id}
                className={cn(
                  "p-3 rounded-lg border",
                  "bg-white dark:bg-slate-900/50 border-neutral-200 dark:border-slate-700/50",
                )}
              >
                <div className="flex items-start justify-between">
                  <div className="flex-1">
                    <div className="flex items-center gap-3 mb-2">
                      <span
                        className={cn(
                          "font-medium",
                          "text-neutral-900 dark:text-white",
                        )}
                      >
                        {area.roomZoneId}
                      </span>
                      <span
                        className={cn(
                          "text-xs px-2 py-1 rounded",
                          "bg-brand-harbour-100 dark:bg-brand-harbour-500/20 text-brand-harbour-700 dark:text-brand-harbour-400",
                        )}
                      >
                        {area.affectedSquareFootage.toFixed(2)} m²
                      </span>
                      <span
                        className={cn(
                          "text-xs",
                          "text-neutral-600 dark:text-slate-400",
                        )}
                      >
                        {area.length > 0 && area.width > 0
                          ? `${area.length}m × ${area.width}m × ${area.height}m`
                          : "Dimensions need re-entry"}
                      </span>
                    </div>
                    <div className="flex items-center gap-2 flex-wrap text-xs">
                      <span
                        className={cn("text-neutral-600 dark:text-slate-400")}
                      >
                        Materials:
                      </span>
                      {area.materials.map((material, idx) => (
                        <span
                          key={idx}
                          className={cn(
                            "px-2 py-0.5 rounded",
                            "bg-neutral-200 dark:bg-slate-800 text-neutral-800 dark:text-slate-300",
                          )}
                        >
                          {material}
                        </span>
                      ))}
                      {area.materials.length === 0 && <span>Needs re-entry</span>}
                    </div>
                    <div
                      className={cn(
                        "flex items-center gap-4 mt-2 text-xs",
                        "text-neutral-600 dark:text-slate-400",
                      )}
                    >
                      <span>Source: {area.waterSource}</span>
                      <span>Time: {area.timeSinceLoss == null ? "Unknown" : `${area.timeSinceLoss} hrs`}</span>
                    </div>
                  </div>
                  <div className="ml-4 flex gap-1">
                  <button
                    type="button"
                    onClick={() => handleEditAffectedArea(area)}
                    className="p-1.5 rounded-md text-brand-harbour-700 hover:bg-brand-harbour-500/10 dark:text-brand-harbour-300"
                    title="Edit area"
                    aria-label={`Edit ${area.roomZoneId}`}
                  >
                    <Pencil className="w-4 h-4" />
                  </button>
                  <button
                    type="button"
                    onClick={() => handleRemoveAffectedArea(area.id)}
                    className={cn(
                      "p-1.5 rounded-md transition-all duration-200 hover:scale-110 active:scale-95 group",
                      "text-red-600 dark:text-red-400 hover:text-red-700 dark:hover:text-red-300 hover:bg-red-500/10",
                    )}
                    title="Remove area"
                  >
                    <Trash2 className="w-4 h-4 transition-transform duration-200 group-hover:rotate-12" />
                  </button>
                  </div>
                </div>
              </div>
            ))}
          </div>
        )}
      </div>

      {/* Classification / equipment / drying — S500 water only (RA-1029) */}
      {isWaterDamageClaim(claimType) && (
        <>
      <div
        className={cn(
          "p-6 rounded-lg border",
          "bg-white dark:bg-slate-800/30 border-neutral-200 dark:border-slate-700/50",
        )}
      >
        <h3
          className={cn(
            "text-lg font-semibold mb-4 flex items-center gap-2",
            "text-neutral-900 dark:text-white",
          )}
        >
          <Shield className="w-5 h-5 text-brand-harbour-400" />
          IICRC Classification (Optional Manual Override)
        </h3>
        <p
          className={cn("text-sm mb-4", "text-neutral-600 dark:text-slate-400")}
        >
          The system will automatically classify based on your data. You can
          manually override the classification if needed.
        </p>

        {/* Damage description — feeds rule-based auto-classifier */}
        <div className="mb-4">
          <label
            className={cn(
              "block text-sm font-medium mb-1",
              "text-neutral-700 dark:text-slate-300",
            )}
          >
            Describe the Damage (optional — improves auto-classification)
          </label>
          <textarea
            rows={3}
            disabled={creatingInspection}
            value={damageDescription}
            onChange={(e) => setDamageDescription(e.target.value)}
            className={cn(
              "w-full px-4 py-2 rounded-lg focus:outline-none focus:border-brand-harbour-500 resize-none",
              "bg-neutral-50 dark:bg-slate-700/50 border border-neutral-300 dark:border-slate-600",
              "text-neutral-900 dark:text-white placeholder-neutral-500 dark:placeholder-slate-400",
            )}
            placeholder="e.g. Burst pipe in bathroom, grey water from washing machine overflow, sewage backup in basement…"
          />
          <ClassificationSuggestion
            description={damageDescription}
            averageMoistureReading={
              currentReadings.length > 0
                ? currentReadings.reduce(
                    (sum: number, r: { moistureLevel: number }) =>
                      sum + r.moistureLevel,
                    0,
                  ) / currentReadings.length
                : undefined
            }
            onApply={(result, _claimTypes) => {
              if (result.damageCategory || result.damageClass) {
                setManualClassification({
                  category: result.damageCategory
                    ? String(result.damageCategory)
                    : (manualClassification?.category ?? ""),
                  class: result.damageClass
                    ? String(result.damageClass)
                    : (manualClassification?.class ?? ""),
                });
              }
              // _claimTypes carries the full multi-loss selection — available for future
              // scope generation call-sites that accept claimTypes: string[].
            }}
          />
        </div>

        <div className="grid grid-cols-1 md:grid-cols-2 gap-6">
          {/* Water Category Selector */}
          <div>
            <label
              className={cn(
                "block text-sm font-medium mb-3",
                "text-neutral-700 dark:text-slate-300",
              )}
            >
              Water Category (IICRC S500)
            </label>
            <div className="space-y-2">
              {WATER_CATEGORIES.map((category) => (
                <label
                  key={category.value}
                  className={cn(
                    "flex items-start gap-3 p-3 rounded-lg cursor-pointer transition-colors",
                    "bg-neutral-100 dark:bg-slate-900/50 border border-neutral-200 dark:border-slate-600",
                    "hover:bg-neutral-200 dark:hover:bg-slate-900/70",
                  )}
                >
                  <input
                    type="radio"
                    name="waterCategory"
                    value={category.value}
                    checked={manualClassification?.category === category.value}
                    onChange={(e) =>
                      setManualClassification((prev) => ({
                        ...prev,
                        category: e.target.value,
                        class: prev?.class || "",
                      }))
                    }
                    className={cn(
                      "mt-1 w-4 h-4 text-brand-harbour-500 focus:ring-brand-harbour-500",
                      "border-neutral-300 dark:border-slate-600 bg-white dark:bg-slate-700",
                    )}
                  />
                  <div className="flex-1">
                    <div
                      className={cn(
                        "font-medium text-sm",
                        "text-neutral-900 dark:text-white",
                      )}
                    >
                      {category.label}
                    </div>
                    <div
                      className={cn(
                        "text-xs mt-0.5",
                        "text-neutral-600 dark:text-slate-400",
                      )}
                    >
                      {category.description}
                    </div>
                  </div>
                </label>
              ))}
            </div>
          </div>

          {/* Water Class Selector */}
          <div>
            <label
              className={cn(
                "block text-sm font-medium mb-3",
                "text-neutral-700 dark:text-slate-300",
              )}
            >
              Water Class (IICRC S500)
            </label>
            <div className="space-y-2">
              {WATER_CLASSES.map((waterClass) => (
                <label
                  key={waterClass.value}
                  className={cn(
                    "flex items-start gap-3 p-3 rounded-lg cursor-pointer transition-colors",
                    "bg-neutral-100 dark:bg-slate-900/50 border border-neutral-200 dark:border-slate-600",
                    "hover:bg-neutral-200 dark:hover:bg-slate-900/70",
                  )}
                >
                  <input
                    type="radio"
                    name="waterClass"
                    value={waterClass.value}
                    checked={manualClassification?.class === waterClass.value}
                    onChange={(e) =>
                      setManualClassification((prev) => ({
                        category: prev?.category || "",
                        class: e.target.value,
                      }))
                    }
                    className={cn(
                      "mt-1 w-4 h-4 text-brand-harbour-500 focus:ring-brand-harbour-500",
                      "border-neutral-300 dark:border-slate-600 bg-white dark:bg-slate-700",
                    )}
                  />
                  <div className="flex-1">
                    <div
                      className={cn(
                        "font-medium text-sm",
                        "text-neutral-900 dark:text-white",
                      )}
                    >
                      {waterClass.label}
                    </div>
                    <div
                      className={cn(
                        "text-xs mt-0.5",
                        "text-neutral-600 dark:text-slate-400",
                      )}
                    >
                      {waterClass.description}
                    </div>
                  </div>
                </label>
              ))}
            </div>
          </div>
        </div>

        {manualClassification && (
          <div className="mt-4 p-3 bg-brand-harbour-500/10 border border-brand-harbour-500/30 rounded-lg">
            <p className={cn("text-sm", "text-brand-harbour-700 dark:text-brand-harbour-400")}>
              <strong>Manual Override Active:</strong> Category{" "}
              {manualClassification.category}, Class{" "}
              {manualClassification.class}
            </p>
            <button
              type="button"
              onClick={() => setManualClassification(null)}
              className={cn(
                "mt-2 text-xs underline",
                "text-brand-harbour-600 dark:text-brand-harbour-400 hover:text-brand-harbour-700 dark:hover:text-brand-harbour-300",
              )}
            >
              Clear manual override (use auto-classification)
            </button>
          </div>
        )}
      </div>

      {/* Scope Items (Checklist) */}
      <div
        className={cn(
          "p-6 rounded-lg border",
          "bg-white dark:bg-slate-800/30 border-neutral-200 dark:border-slate-700/50",
        )}
      >
        <h3
          className={cn(
            "text-lg font-semibold mb-4 flex items-center gap-2",
            "text-neutral-900 dark:text-white",
          )}
        >
          <ClipboardCheck className="w-5 h-5 text-brand-harbour-400" />
          Scope Items
        </h3>
        <p
          className={cn("text-sm mb-4", "text-neutral-600 dark:text-slate-400")}
        >
          Select all applicable scope items. The system will automatically
          determine required items based on classification.
        </p>

        <div className="grid grid-cols-1 md:grid-cols-2 gap-3 mb-6">
          {SCOPE_ITEM_TYPES.map((item) => (
            <div
              key={item.id}
              className={cn(
                "flex items-center gap-3 p-3 rounded-lg",
                "bg-neutral-100 dark:bg-slate-900/50",
              )}
            >
              <input
                type="checkbox"
                checked={selectedScopeItems.has(item.id)}
                onChange={() => handleScopeItemToggle(item.id)}
                className={cn(
                  "w-4 h-4 rounded border text-brand-harbour-500 focus:ring-brand-harbour-500",
                  "border-neutral-300 dark:border-slate-600 bg-white dark:bg-slate-700",
                )}
              />
              <label
                className={cn(
                  "text-sm flex-1",
                  "text-neutral-900 dark:text-white",
                )}
              >
                {item.label}
              </label>
              {item.id === "demolish_drywall" &&
                selectedScopeItems.has(item.id) && (
                  <input
                    type="text"
                    placeholder="Height (e.g., 2ft)"
                    value={scopeItemSpecs[item.id] || ""}
                    onChange={(e) => {
                      // RA-8756: the edit belongs to the one line this field
                      // shows; a type with no line yet gets its client id now.
                      if (!scopeRowIds.current[item.id]?.length) {
                        scopeRowIds.current[item.id] = [crypto.randomUUID()];
                      }
                      const rowId = (scopeSpecRowIds.current[item.id] ??=
                        scopeRowIds.current[item.id][0]);
                      editedScopeSpecRows.current[rowId] =
                        (editedScopeSpecRows.current[rowId] ?? 0) + 1;
                      setScopeItemSpecs((prev) => ({
                        ...prev,
                        [item.id]: e.target.value,
                      }));
                    }}
                    className="w-24 px-2 py-1 bg-slate-700/50 border border-slate-600 rounded text-white text-xs"
                  />
                )}
            </div>
          ))}
        </div>

        {/* Equipment Selection */}
        <div className="mb-6">
          <h4
            className={cn(
              "text-sm font-semibold mb-3",
              "text-neutral-800 dark:text-slate-300",
            )}
          >
            Equipment Required
          </h4>
          <div
            className={cn(
              "grid grid-cols-1 md:grid-cols-3 gap-3 mb-3 p-3 rounded-lg",
              "bg-neutral-100 dark:bg-slate-900/50",
            )}
          >
            <div>
              <label
                className={cn(
                  "block text-xs font-medium mb-1",
                  "text-neutral-600 dark:text-slate-400",
                )}
              >
                Equipment Type
              </label>
              <select
                value={newEquipment.type}
                onChange={(e) =>
                  setNewEquipment((prev) => ({ ...prev, type: e.target.value }))
                }
                className={cn(
                  "w-full px-3 py-2 rounded-lg focus:outline-none focus:border-brand-harbour-500 text-sm",
                  "bg-neutral-50 dark:bg-slate-700/50 border border-neutral-300 dark:border-slate-600",
                  "text-neutral-900 dark:text-white placeholder-neutral-500 dark:placeholder-slate-400",
                )}
              >
                {EQUIPMENT_TYPES.map((type) => (
                  <option key={type} value={type}>
                    {type}
                  </option>
                ))}
              </select>
            </div>
            <div>
              <label
                className={cn(
                  "block text-xs font-medium mb-1",
                  "text-neutral-600 dark:text-slate-400",
                )}
              >
                Quantity
              </label>
              <input
                type="number"
                min="1"
                value={newEquipment.quantity}
                onChange={(e) =>
                  setNewEquipment((prev) => ({
                    ...prev,
                    quantity: parseInt(e.target.value) || 1,
                  }))
                }
                className={cn(
                  "w-full px-3 py-2 rounded-lg focus:outline-none focus:border-brand-harbour-500 text-sm",
                  "bg-neutral-50 dark:bg-slate-700/50 border border-neutral-300 dark:border-slate-600",
                  "text-neutral-900 dark:text-white placeholder-neutral-500 dark:placeholder-slate-400",
                )}
              />
            </div>
            <div className="flex items-end">
              <button
                type="button"
                onClick={() => {
                  if (newEquipment.quantity < 1) {
                    toast.error("Quantity must be at least 1");
                    return;
                  }
                  setEquipmentSelection([
                    ...equipmentSelection,
                    {
                      id: Date.now().toString(),
                      ...newEquipment,
                    },
                  ]);
                  setNewEquipment({ type: EQUIPMENT_TYPES[0], quantity: 1 });
                  toast.success("Equipment added");
                }}
                className="w-full px-4 py-2 bg-brand-navy text-white rounded-lg transition-all duration-200 flex items-center justify-center gap-2"
              >
                <Plus className="w-4 h-4" />
                <span className="text-sm font-medium">Add</span>
              </button>
            </div>
          </div>

          {equipmentSelection.length > 0 && (
            <div className="space-y-2">
              {equipmentSelection.map((eq) => (
                <div
                  key={eq.id}
                  className={cn(
                    "flex items-center justify-between p-2 rounded-lg text-sm",
                    "bg-neutral-100 dark:bg-slate-900/50",
                  )}
                >
                  <span className={cn("text-neutral-900 dark:text-white")}>
                    {eq.quantity}x {eq.type}
                  </span>
                  <button
                    type="button"
                    onClick={() => {
                      setEquipmentSelection(
                        equipmentSelection.filter((e) => e.id !== eq.id),
                      );
                      toast.success("Equipment removed");
                    }}
                    className={cn(
                      "p-1 rounded transition-colors",
                      "text-red-600 dark:text-red-400 hover:text-red-700 dark:hover:text-red-300 hover:bg-red-500/10",
                    )}
                  >
                    <Trash2 className="w-4 h-4" />
                  </button>
                </div>
              ))}
            </div>
          )}
        </div>

        {/* Drying Duration */}
        <div>
          <h4
            className={cn(
              "text-sm font-semibold mb-3",
              "text-neutral-800 dark:text-slate-300",
            )}
          >
            Drying Duration
          </h4>
          <div className="flex items-center gap-4">
            <div className="flex-1">
              <label
                className={cn(
                  "block text-xs font-medium mb-1",
                  "text-neutral-600 dark:text-slate-400",
                )}
              >
                Estimated Drying Duration (Days)
              </label>
              <input
                type="number"
                min="1"
                max="30"
                value={dryingDuration}
                onChange={(e) =>
                  setDryingDuration(parseInt(e.target.value) || 4)
                }
                className={cn(
                  "w-full px-3 py-2 rounded-lg focus:outline-none focus:border-brand-harbour-500 text-sm",
                  "bg-neutral-50 dark:bg-slate-700/50 border border-neutral-300 dark:border-slate-600",
                  "text-neutral-900 dark:text-white placeholder-neutral-500 dark:placeholder-slate-400",
                )}
              />
            </div>
            <div className="pt-6">
              <span
                className={cn(
                  "text-sm",
                  "text-neutral-600 dark:text-slate-400",
                )}
              >
                {dryingDuration === 1 ? "1 day" : `${dryingDuration} days`}
              </span>
            </div>
          </div>
          <p className="text-xs text-slate-500 mt-2">
            Estimated duration for complete drying based on affected area and
            classification
          </p>
        </div>
      </div>
        </>
      )}

      {/* Photos */}
      <div
        className={cn(
          "p-6 rounded-lg border",
          "bg-white dark:bg-slate-800/30 border-neutral-200 dark:border-slate-700/50",
        )}
      >
        <h3
          className={cn(
            "text-lg font-semibold mb-4 flex items-center gap-2",
            "text-neutral-900 dark:text-white",
          )}
        >
          <Camera className="w-5 h-5" />
          Photos <span className="text-destructive">*</span>
        </h3>

        {validationErrors.photos && (
          <div className="mb-4 p-3 bg-red-500/10 border border-red-500/30 rounded-lg">
            <p className="text-destructive text-sm">{validationErrors.photos}</p>
          </div>
        )}

        <div className="grid grid-cols-2 md:grid-cols-4 gap-4">
          {photos.map((photo, index) => (
            <div key={photo.id || index} className="relative">
              {photo.uploading ? (
                <div
                  className={cn(
                    "w-full h-32 rounded-lg border-2 flex items-center justify-center",
                    "border-neutral-300 dark:border-slate-600 bg-neutral-100 dark:bg-slate-900/50",
                  )}
                >
                  <Loader2 className="w-6 h-6 animate-spin text-brand-harbour-500" />
                </div>
              ) : photo.error && photo.file ? (
                <div role="status" className="min-h-32 rounded-lg border border-amber-500/50 p-2 text-xs">
                  <p className="font-medium break-all">{photo.originalFile?.name ?? photo.file.name}</p>
                  <p className="mt-1 text-amber-700 dark:text-amber-300">{photo.error}</p>
                  <p className="mt-1 text-amber-700 dark:text-amber-300">The upload may have reached this inspection. Retry with the same file, or save your original before removing this selection.</p>
                  <div className="mt-2 flex gap-2">
                    <button type="button" disabled={uploadingPhotos} onClick={() => void handleRetryPhoto(photo)} className="rounded border px-2 py-1 disabled:opacity-50">
                      Retry this photo
                    </button>
                    <button type="button" onClick={() => handleSaveOriginalPhoto(photo)} className="rounded border px-2 py-1">
                      Save original copy
                    </button>
                    <button type="button" onClick={() => handleRemoveFailedPhoto(photo)} className="rounded border px-2 py-1">
                      Remove selection
                    </button>
                  </div>
                </div>
              ) : (
                <>
                  <img
                    src={
                      photo.url ||
                      (photo.file ? URL.createObjectURL(photo.file) : "")
                    }
                    alt={`Photo ${index + 1}`}
                    className={cn(
                      "w-full h-32 object-cover rounded-lg border-2",
                      "border-neutral-300 dark:border-slate-600",
                    )}
                  />
                  <button
                    type="button"
                    onClick={() => void handleRemovePhoto(photo.id)}
                    disabled={deletingPhotoId !== null}
                    className="absolute -top-2 -right-2 bg-red-500 text-white rounded-full w-6 h-6 flex items-center justify-center text-xs hover:bg-red-600 hover:scale-110 active:scale-95 transition-all duration-200 shadow-md hover:shadow-lg group"
                    title="Remove photo"
                  >
                    <X className="w-3.5 h-3.5 transition-transform duration-200 group-hover:rotate-90" />
                  </button>
                </>
              )}
            </div>
          ))}

          <label
            className={cn(
              "w-full h-32 border-2 border-dashed rounded-lg flex items-center justify-center cursor-pointer transition-all duration-200 group bg-slate-900/50",
              uploadingPhotos
                ? "border-slate-500 cursor-wait opacity-50"
                : "border-slate-600 hover:border-brand-harbour-500 hover:bg-slate-800/50 hover:scale-[1.02] active:scale-[0.98]",
            )}
          >
            <div className="text-center">
              {uploadingPhotos ? (
                <Loader2 className="w-8 h-8 text-brand-harbour-400 mx-auto mb-2 animate-spin" />
              ) : (
                <Upload className="w-8 h-8 text-slate-400 group-hover:text-brand-harbour-400 mx-auto mb-2 transition-all duration-200 group-hover:scale-110 group-hover:-translate-y-1" />
              )}
              <span
                className={cn(
                  "text-xs transition-colors duration-200 font-medium",
                  uploadingPhotos
                    ? "text-slate-500"
                    : "text-slate-400 group-hover:text-brand-harbour-400",
                )}
              >
                {uploadingPhotos ? "Uploading..." : "Add Photo"}
              </span>
            </div>
            <input
              type="file"
              accept="image/*"
              multiple
              onChange={handlePhotoUpload}
              disabled={uploadingPhotos}
              className="hidden"
            />
          </label>
        </div>
        <p className="text-xs text-slate-400 mt-2">
          {!claimType
            ? "Select a claim type, then enter address and postcode before uploading photos."
            : !propertyAddress.trim() || !propertyPostcode.trim()
              ? "Enter property address and postcode first. Inspection will be created automatically, then you can upload photos."
              : inspectionId
                ? "Upload photos of each affected area."
                : "Photos upload as soon as you pick them — the inspection is created automatically if needed."}
        </p>
      </div>

      {inspectionId && (
        <div className="space-y-2">
          <MakeSafeChecklist
            ref={makeSafeChecklistRef}
            inspectionId={inspectionId}
            seed={makeSafeSeed}
          />
          <p className="text-xs text-muted-foreground">
            Mark each item applicable or N/A, and tick completed items. At least
            one applicable item must be complete before submit. Saved with draft,
            review, or submit.
          </p>
        </div>
      )}

      {/* Action Buttons */}
      <div className="sticky bottom-0 z-10 flex justify-end gap-4 py-4 px-0 bg-white dark:bg-slate-950 border-t border-neutral-200 dark:border-slate-800">
        {onCancel && (
          <button
            type="button"
            onClick={onCancel}
            className={cn(
              "px-6 py-2 rounded-lg transition-all duration-200 hover:scale-[1.02] active:scale-[0.98] shadow-sm hover:shadow-md",
              "border border-neutral-300 dark:border-slate-600 hover:bg-neutral-100 dark:hover:bg-slate-700/50 hover:border-neutral-400 dark:hover:border-slate-500",
              "text-neutral-900 dark:text-white",
            )}
          >
            Cancel
          </button>
        )}
        <button
          type="button"
          onClick={handleSaveDraft}
          disabled={
            saving || deletingPhotoId !== null || !propertyAddress.trim() || !propertyPostcode.trim()
          }
          className={cn(
            "px-6 py-2 rounded-lg transition-all duration-200 hover:scale-[1.02] active:scale-[0.98] shadow-sm hover:shadow-md disabled:opacity-50 disabled:cursor-not-allowed",
            "border border-neutral-300 dark:border-slate-600 hover:bg-neutral-100 dark:hover:bg-slate-700/50 hover:border-neutral-400 dark:hover:border-slate-500",
            "text-neutral-900 dark:text-white",
          )}
        >
          {saving ? "Saving..." : "Save Draft"}
        </button>
        <button
          type="button"
          onClick={handleReview}
          disabled={saving || deletingPhotoId !== null}
          className="flex items-center gap-2 px-6 py-2 bg-brand-navy rounded-lg font-medium hover:shadow-lg hover:scale-[1.02] active:scale-[0.98] transition-all duration-200 disabled:opacity-50 disabled:cursor-not-allowed disabled:hover:scale-100 disabled:hover:shadow-none text-white group"
        >
          <ClipboardCheck className="w-4 h-4 transition-transform duration-200 group-hover:scale-110" />
          <span>Review & Submit</span>
          <ArrowRight className="w-4 h-4 transition-transform duration-200 group-hover:translate-x-1" />
        </button>
      </div>

      {/* Slice 1 PR-A: typed room not yet added */}
      <Dialog
        open={unaddedAreaAction !== null}
        onOpenChange={(open) => {
          if (!open) setUnaddedAreaAction(null);
        }}
      >
        <DialogContent
          className="max-w-md bg-slate-900 border-slate-700"
          onCloseAutoFocus={(event) => {
            // The button that opened this may be gone (Submit is on the review
            // screen), so focus goes back to the room being typed.
            event.preventDefault();
            document.getElementById("affected-area-room-name")?.focus();
          }}
        >
          <DialogHeader>
            <DialogTitle className="text-xl font-semibold text-white">
              This room has not been added
            </DialogTitle>
            <DialogDescription className="text-slate-300">
              You typed details for{" "}
              {formatRoomZoneLabel(newAffectedArea.roomType, newAffectedArea.roomName) || "this room"}{" "}
              but did not add it to the job. Add it now, or discard what you typed.
            </DialogDescription>
          </DialogHeader>
          <DialogFooter className="gap-2">
            <button
              type="button"
              onClick={handleUnaddedAreaDiscard}
              className="px-4 py-2 rounded-lg border border-slate-600 text-white hover:bg-slate-700/50 transition-colors"
            >
              Discard
            </button>
            <button
              type="button"
              onClick={handleUnaddedAreaAdd}
              className="px-4 py-2 rounded-lg bg-brand-navy text-white font-medium hover:shadow-lg transition-all"
            >
              {editingAffectedAreaId ? "Update room" : "Add room"}
            </button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* Quick Fill Modal */}
      <Dialog open={showQuickFillModal} onOpenChange={setShowQuickFillModal}>
        <DialogContent className="max-w-2xl bg-slate-900 border-slate-700">
          <DialogHeader>
            <DialogTitle className="text-2xl font-semibold text-white flex items-center gap-2">
              <Zap className="w-6 h-6 text-purple-400" />
              Quick Fill Test Data
            </DialogTitle>
            <DialogDescription
              className={cn("text-neutral-600 dark:text-slate-400")}
            >
              Choose a use case to populate the form with sample NIR inspection
              data for testing
            </DialogDescription>
          </DialogHeader>

          <div className="mt-4 space-y-3 max-h-[500px] overflow-y-auto">
            {NIR_QUICK_FILL_USE_CASES.map((useCase) => (
              <button
                key={useCase.id}
                type="button"
                onClick={() => populateQuickFillData(useCase.id)}
                className="w-full p-4 rounded-lg border-2 border-slate-700 bg-slate-800 hover:border-purple-500 hover:bg-slate-800/80 transition-all text-left group"
              >
                <div className="flex items-start justify-between gap-4">
                  <div className="flex-1">
                    <h3 className="text-lg font-semibold mb-1 text-white group-hover:text-purple-300 transition-colors">
                      {useCase.name}
                    </h3>
                    <p className="text-sm text-slate-400">
                      {useCase.description}
                    </p>
                  </div>
                  <ArrowRight className="w-5 h-5 text-slate-500 group-hover:text-purple-400 transition-colors flex-shrink-0" />
                </div>
              </button>
            ))}
          </div>
        </DialogContent>
      </Dialog>
    </div>
  );
}
