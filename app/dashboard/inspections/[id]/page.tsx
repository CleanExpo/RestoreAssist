"use client";

import { useState, useEffect, use, useMemo, useCallback, useRef } from "react";
import { useRouter } from "next/navigation";
import { useSession } from "next-auth/react";
import toast from "react-hot-toast";
import { apiErrorMessage } from "@/lib/api-error-message";
import {
  readBlockedPricing,
  type BlockedPricing,
} from "@/lib/pricing/blocked-line";
import { BlockedPricingNotice } from "@/components/pricing/BlockedPricingNotice";
import {
  parseApiError,
  type ParsedApiError,
} from "@/lib/client/parse-api-error";
import { DetailLoadErrorPanel } from "@/components/dashboard/DetailLoadErrorPanel";
import { AssignTechnician } from "@/components/inspection/AssignTechnician";
import { EngagementLicenceModal } from "@/components/attestation/EngagementLicenceModal";
import { cn } from "@/lib/utils";
import {
  canGenerateDisputePack,
  canUseOwnerJobActions,
  failedResponseMessage,
} from "@/lib/inspections/job-actions";
import {
  inspectionStatusAllowsDisputePack,
  inspectionStatusAllowsNirReport,
  inspectionStatusAllowsSignOff,
} from "@/lib/inspections/active-status";
import {
  ATTENDANCE_NOT_RECORDED_LABEL,
  formatAttendanceDateEnAu,
} from "@/lib/inspections/format-attendance-date";
import { resolveAreaSqm } from "@/lib/units";
import { parseReadingInput } from "@/lib/forms/parse-reading-input";
import { onSyncQueueChanged } from "@/lib/offline/sync-status-event";
import { useQueuedReadings } from "@/lib/offline/use-queued-readings";
import MoistureMappingCanvas from "@/components/inspection/MoistureMappingCanvas";
import { STATUS_COLORS, type GoalStatus } from "@/lib/iicrc-dry-standards";
import {
  currentReadings,
  judgeScreenReadings,
  verdictText,
} from "@/lib/moisture/judged-readings";
import { readingText } from "@/lib/moisture/units";
import { useConfirmDialog } from "@/components/ConfirmDialog";
import { NirPilotSurvey } from "@/components/nir-pilot-survey";
import { MobileNav } from "@/components/mobile/MobileNav";
import { CapturePhotoFab } from "@/components/inspection/CapturePhotoFab";
import { InspectionPhotoUploadControl } from "@/components/inspection/InspectionPhotoUploadControl";
import { EvidenceQueueRecovery } from "@/components/inspection/EvidenceQueueRecovery";
import InspectionEvidenceReadinessPanel, {
  type InspectionEvidenceTab,
} from "@/components/inspection/InspectionEvidenceReadinessPanel";
import HandoverPackagePanel from "@/components/inspection/HandoverPackagePanel";
import { MakeSafeChecklist } from "@/components/inspection/MakeSafeChecklist";
import { SwmsPanel } from "@/components/inspection/SwmsPanel";
import { ClaimContextBanner } from "@/components/inspection/ClaimContextBanner";
import { JobAppointmentsPanel } from "@/components/inspection/JobAppointmentsPanel";
import { FieldAssistPanel } from "@/components/inspection/FieldAssistPanel";
import { InspectionWorkflowStrip } from "@/components/inspection/InspectionWorkflowStrip";
import { InspectionWorkspaceLinks } from "@/components/inspection/InspectionWorkspaceLinks";
import { InspectionJourneyGuide } from "@/components/inspection/InspectionJourneyGuide";
import { SketchRoomCoveragePanel } from "@/components/inspection/SketchRoomCoveragePanel";
import { SketchMeasurementChecklistLoader } from "@/components/inspection/SketchMeasurementChecklistLoader";
import {
  PULSE_JOB_TOGGLE_HINT,
  PULSE_JOB_TOGGLE_LABEL,
} from "@/lib/pulse/pulse-inspection-ui-copy";
import { FloorPlanFieldGuide } from "@/components/inspection/FloorPlanFieldGuide";
import EnvironmentalSummary from "@/components/inspection/EnvironmentalSummary";
import {
  latestEnvironmentalReading,
  type EnvironmentalReading,
} from "@/lib/inspections/latest-environmental-reading";
import type { RequiredEvidenceProgress } from "@/lib/evidence/evidence-readiness";
import {
  pointsFromReadings,
  saveReadingPlacement,
} from "@/lib/moisture/moisture-map-placement";
import {
  moistureReadingsRequired,
  type IicrcClaimType,
} from "@/lib/nir-standards-mapping";
import dynamic from "next/dynamic";
/** How long the server could still be saving a change it never answered. */
const LATE_SAVE_MS = 60_000;

/** False when a proxy gave up waiting: the server may still be saving it. */
const gaveAnswer = (res: Response) => res.status !== 502 && res.status !== 504;

const PortalInvitePanel = dynamic(
  () => import("@/components/inspection/PortalInvitePanel"),
  { ssr: false },
);
// RA-1125 MVP — promote SketchEditorV2 to the active editor.
// V2 is the composable, tablet-first rewrite with multi-floor tabs,
// scale calibration, React-DOM moisture-pin overlay, and scope-save
// parity with V1 (same `/api/inspections/[id]/sketches` endpoints +
// same `/sketches/pdf` export). Props are a strict superset of V1's.
// Legacy `SketchEditor.tsx` is left in the tree for one release
// cycle in case a rollback is needed; follow-up ticket removes it
// once prod telemetry shows V2 is clean.
const SketchEditor = dynamic(
  () =>
    import("@/components/sketch/SketchEditorV2").then((m) => ({
      default: m.SketchEditorV2,
    })),
  { ssr: false },
);
const HomeownerCapturePanel = dynamic(
  () =>
    import("@/components/sketch/HomeownerCapturePanel").then((m) => ({
      default: m.HomeownerCapturePanel,
    })),
  { ssr: false },
);
const ClientPortalLinkButton = dynamic(
  () =>
    import("@/components/inspection/ClientPortalLinkButton").then((m) => ({
      default: m.ClientPortalLinkButton,
    })),
  { ssr: false },
);
const ClientEvidenceReviewPanel = dynamic(
  () =>
    import("@/components/inspection/ClientEvidenceReviewPanel").then((m) => ({
      default: m.ClientEvidenceReviewPanel,
    })),
  { ssr: false },
);
const ExportPdfButton = dynamic(
  () => import("@/components/inspection/ExportPdfButton"),
  { ssr: false },
);
const ActivityTimeline = dynamic(
  () => import("@/components/inspection/ActivityTimeline"),
  { ssr: false },
);
const AutoClassifyPanel = dynamic(
  () => import("@/components/inspection/AutoClassifyPanel"),
  { ssr: false },
);
// Keep sign-off + checklist as static imports — next/dynamic for these
// chunks has been failing under Turbopack ("chunk path empty"), which
// silently drops the completion UI when canSignOff is true.
import InspectionSignOff from "@/components/inspection/InspectionSignOff";
import { Checkbox } from "@/components/ui/checkbox";
import { FieldEvidenceChecklistPanel } from "@/components/inspections/field-evidence-checklist-panel";
import { CarsiTrainingPanel } from "@/components/inspection/CarsiTrainingPanel";
import { NextServicePanel } from "@/components/inspection/NextServicePanel";
import { RoomObservationsPanel } from "@/components/inspection/RoomObservationsPanel";
// SP-A — close-job Sidekick card. Mounts conditional on IN_BILLING status
// (or once-closed render of the locked terminal card via `completedAt`).
const CloseJobPrompt = dynamic(
  () => import("@/components/inspection/CloseJobPrompt"),
  { ssr: false },
);
const ReopenInspectionPrompt = dynamic(
  () => import("@/components/inspection/ReopenInspectionPrompt"),
  { ssr: false },
);
import {
  ArrowLeft,
  Loader2,
  MapPin,
  Calendar,
  User,
  Droplets,
  Thermometer,
  AlertTriangle,
  ClipboardCheck,
  DollarSign,
  Camera,
  Shield,
  Layers,
  CheckCircle2,
  Clock,
  XCircle,
  Map,
  PenLine,
  Receipt,
  Upload,
  History,
  ListChecks,
  Pencil,
  Trash2,
  Plus,
  X,
  Save,
  FileDown,
  Building2,
  Mic,
  Package,
  RotateCcw,
} from "lucide-react";
import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
  DialogFooter,
} from "@/components/ui/dialog";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { Button } from "@/components/ui/button";
import { IICRC_CHECKLISTS } from "@/lib/iicrc-checklists";
import { GroupReadingsPanel } from "@/components/inspection/GroupReadingsPanel";
import { MeterPhotoCapture } from "@/components/inspection/MeterPhotoCapture";
import { InsurerProfilePanel } from "@/components/inspection/InsurerProfilePanel";
import Link from "next/link";
import { isLiveTeacherEnabled } from "@/lib/live-teacher/feature-flag";
import { VoiceAssistant } from "@/components/live-teacher/VoiceAssistant";
import { InspectionSidekick } from "@/components/live-teacher/InspectionSidekick";

type Tab =
  | "overview"
  | "environmental"
  | "moisture"
  | "moisture-map"
  | "sketch"
  | "areas"
  | "classification"
  | "scope"
  | "costs"
  | "photos"
  | "activity"
  | "insurer"
  | "live-teacher";

const ADVANCED_INSPECTION_TABS: Tab[] = [
  "environmental",
  "moisture-map",
  "areas",
  "costs",
  "activity",
  "live-teacher",
];

interface Inspection {
  id: string;
  inspectionNumber: string;
  jobNumber?: string | null;
  propertyAddress: string;
  propertyPostcode: string;
  propertyYearBuilt?: number | null;
  technicianName: string | null;
  technicianId: string | null;
  // The job owner (Inspection.userId). Absent on the demo inspection.
  userId?: string | null;
  status: string;
  inspectionDate: string | null;
  createdAt: string;
  submittedAt: string | null;
  processedAt: string | null;
  signedAt: string | null;
  signedByName: string | null;
  claimType: string | null;
  // SP-A — terminal-state fields.
  completedAt: string | null;
  closeSummary: string | null;
  closePackageStorageKey: string | null;
  // SP-J — client handover package.
  handoverCompletedAt: string | null;
  handoverPackageStorageKey: string | null;
  // RA-6949 — per-job Restoration Pulse notification toggle.
  pulseEnabled: boolean;
  reportId?: string | null;
  clientId?: string | null;
  // RA-7713: the API returns an array (time series since RA-1383); the demo
  // inspection returns a single object. Read it via latestEnvironmentalReading.
  environmentalData: EnvironmentalReading | EnvironmentalReading[] | null;
  /** The goals set for the job, for judging readings as the sign-off does. */
  dryingGoalRecord?: { materialTargets?: unknown } | null;
  moistureReadings: {
    id: string;
    location: string;
    surfaceType: string;
    moistureLevel: number;
    depth: string;
    notes: string | null;
    photoUrl: string | null;
    mapX?: number | null;
    mapY?: number | null;
    sketchRoomId?: string | null;
    sketchRoom?: { id: string; name: string } | null;
    // RA-8509: the job API selects these so the map can use reference readings.
    unit?: string | null;
    isBaseline?: boolean | null;
    invalidatedAt?: string | null;
    recordedAt?: string | null;
    createdAt?: string | null;
  }[];
  affectedAreas: {
    id: string;
    roomZoneId: string;
    affectedAreaSqm: number | null;
    affectedSquareFootage: number;
    waterSource: string;
    timeSinceLoss: number | null;
    category: string | null;
    class: string | null;
    description: string | null;
  }[];
  scopeItems: {
    id: string;
    itemType: string;
    description: string;
    quantity: number | null;
    unit: string | null;
    justification: string | null;
    isRequired: boolean;
    isSelected: boolean;
    autoDetermined: boolean;
  }[];
  classifications: {
    id: string;
    category: string;
    class: string;
    justification: string;
    standardReference: string;
    confidence: number | null;
  }[];
  costEstimates: {
    id: string;
    category: string;
    description: string;
    quantity: number;
    unit: string;
    rate: number;
    subtotal: number;
    total: number;
  }[];
  photos: {
    id: string;
    url: string;
    thumbnailUrl: string | null;
    location: string | null;
    description: string | null;
    timestamp: string;
  }[];
  auditLogs: {
    id: string;
    action: string;
    timestamp: string;
  }[];
}

const STATUS_STEPS = [
  "DRAFT",
  "SUBMITTED",
  "PROCESSING",
  "CLASSIFIED",
  "SCOPED",
  "ESTIMATED",
  "IN_BILLING",
  "CLOSED",
  "ARCHIVED",
  "COMPLETED",
];

/** Shared surface for hub sections — one visual language across the page. */
const INSPECTION_HUB_CARD =
  "rounded-xl border border-neutral-200/80 dark:border-slate-700/60 bg-white dark:bg-slate-900/40 shadow-sm";

function formatWorkflowStatusLabel(step: string): string {
  return step
    .split("_")
    .map((part) => part.charAt(0) + part.slice(1).toLowerCase())
    .join(" ");
}

function decodeDisplayText(value: string): string {
  return value
    .replace(/&#x27;/gi, "'")
    .replace(/&#39;/g, "'")
    .replace(/&quot;/g, '"')
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">");
}

function StatusTimeline({ currentStatus }: { currentStatus: string }) {
  const currentIndex = STATUS_STEPS.indexOf(currentStatus);
  const isRejected = currentStatus === "REJECTED";

  return (
    <div className="flex items-center gap-1 overflow-x-auto pb-2">
      {STATUS_STEPS.map((step, i) => {
        const isActive = i === currentIndex;
        const isComplete = i < currentIndex;
        return (
          <div key={step} className="flex items-center">
            <div
              className={cn(
                "flex items-center gap-1.5 px-2.5 py-1 rounded-full text-xs font-medium whitespace-nowrap transition-all",
                isComplete &&
                  "bg-success-subtle text-success-subtle-foreground",
                isActive &&
                  !isRejected &&
                  "bg-brand-harbour-100 dark:bg-brand-harbour-900/30 text-brand-harbour-700 dark:text-brand-harbour-400 ring-2 ring-brand-harbour-500/30",
                isActive &&
                  isRejected &&
                  "bg-destructive-subtle text-destructive-subtle-foreground ring-2 ring-red-500/30",
                !isComplete &&
                  !isActive &&
                  "bg-neutral-100 dark:bg-slate-800 text-neutral-600 dark:text-slate-500",
              )}
            >
              {isComplete ? (
                <CheckCircle2 size={12} />
              ) : isActive ? (
                <Clock size={12} />
              ) : null}
              {formatWorkflowStatusLabel(step)}
            </div>
            {i < STATUS_STEPS.length - 1 && (
              <div
                className={cn(
                  "w-4 h-0.5 mx-0.5",
                  i < currentIndex
                    ? "bg-emerald-400"
                    : "bg-neutral-200 dark:bg-slate-700",
                )}
              />
            )}
          </div>
        );
      })}
      {isRejected && (
        <div className="flex items-center">
          <div className="w-4 h-0.5 mx-0.5 bg-red-400" />
          <div className="flex items-center gap-1.5 px-2.5 py-1 rounded-full text-xs font-medium bg-destructive-subtle text-destructive-subtle-foreground ring-2 ring-red-500/30">
            <XCircle size={12} /> Rejected
          </div>
        </div>
      )}
    </div>
  );
}

type MeterUnit = "PERCENT_MC" | "WME";

/** Points, not an average: scales, dates and references don't average. */
function pointsSummary(judged: ReturnType<typeof judgeScreenReadings>): string {
  const now = currentReadings(judged);
  if (now.length === 0) return "No monitored points yet";
  const atGoal = now.filter((r) => r.status === "dry").length;
  return `${atGoal} of ${now.length} ${now.length === 1 ? "point" : "points"} at goal now`;
}

const verdictTone = ({ status }: { status: GoalStatus | null }) =>
  status
    ? cn(STATUS_COLORS[status].bg, STATUS_COLORS[status].text)
    : "bg-slate-100 text-slate-700 dark:bg-slate-500/10 dark:text-slate-300";

export default function InspectionDetailPage({
  params,
}: {
  params: Promise<{ id: string }>;
}) {
  const { id } = use(params);
  const router = useRouter();
  const confirm = useConfirmDialog();
  const { data: session } = useSession();
  // T13: EngagementLicenceModal gate for IICRC report generation (rule 28).
  const [licenceModalOpen, setLicenceModalOpen] = useState(false);
  const [inspection, setInspection] = useState<Inspection | null>(null);
  // RA-8683: the server's own answer on whether money was withheld from this
  // viewer (the close summary is withheld with it).
  const [moneyWithheld, setMoneyWithheld] = useState(false);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<ParsedApiError | null>(null);
  const [activeTab, setActiveTab] = useState<Tab>("overview");
  const [moreSectionsOpen, setMoreSectionsOpen] = useState(false);
  const [sketchFocusRoomId, setSketchFocusRoomId] = useState<string | null>(
    null,
  );
  const [sketchMapMoisture, setSketchMapMoisture] = useState(false);
  const [scopeRoomHint, setScopeRoomHint] = useState<string | null>(null);
  const [sketchReloadToken, setSketchReloadToken] = useState(0);

  // Deep-link from field evidence checklist: ?tab=areas (etc.).
  // Re-read on job change so a previous inspection's Sketch tab does not
  // stick onto the next job (RA-7542 post-nav chrome).
  useEffect(() => {
    if (typeof window === "undefined") return;
    const searchParams = new URLSearchParams(window.location.search);
    const tabParam = searchParams.get("tab");
    const allowed: Tab[] = [
      "overview",
      "environmental",
      "moisture",
      "moisture-map",
      "sketch",
      "areas",
      "classification",
      "scope",
      "costs",
      "photos",
      "activity",
      "insurer",
      "live-teacher",
    ];
    if (tabParam && allowed.includes(tabParam as Tab)) {
      setActiveTab(tabParam as Tab);
      if (ADVANCED_INSPECTION_TABS.includes(tabParam as Tab)) {
        setMoreSectionsOpen(true);
      }
      const sketchRoomId = searchParams.get("sketchRoomId");
      const roomName = searchParams.get("roomName");
      setSketchFocusRoomId(sketchRoomId);
      setSketchMapMoisture(searchParams.get("mapMoisture") === "1");
      setScopeRoomHint(searchParams.get("roomZone"));
      if (tabParam === "moisture" && sketchRoomId) {
        setMoistureForm((f) => ({
          ...f,
          sketchRoomId,
          location: roomName?.trim() || f.location,
        }));
      }
      return;
    }
    setSketchFocusRoomId(null);
    setSketchMapMoisture(false);
    setScopeRoomHint(null);
    setActiveTab("overview");
  }, [id]);

  // Wave 3 — leave moisture tabs if claim type is not water. Not before the
  // job has loaded: that sent every ?tab=moisture link to Overview.
  useEffect(() => {
    if (!inspection) return;
    const waterOnly =
      moistureReadingsRequired(
        inspection?.claimType as IicrcClaimType | null | undefined,
      );
    if (
      !waterOnly &&
      (activeTab === "moisture" || activeTab === "moisture-map")
    ) {
      setActiveTab("overview");
    }
  }, [inspection, activeTab]);

  const [scopeItems, setScopeItems] = useState<Inspection["scopeItems"]>([]);
  const [showAddScope, setShowAddScope] = useState(false);
  const [editingScopeItem, setEditingScopeItem] = useState<string | null>(null);
  const [addScopeForm, setAddScopeForm] = useState({
    description: "",
    itemType: "",
    quantity: "",
    unit: "",
  });
  const [editScopeForm, setEditScopeForm] = useState({
    description: "",
    quantity: "",
    unit: "",
  });
  const [envData, setEnvData] = useState<EnvironmentalReading | null>(null);
  // RA-7713: required Field Evidence Checklist progress caps the readiness %.
  const [requiredEvidence, setRequiredEvidence] =
    useState<RequiredEvidenceProgress | null>(null);
  const [showEnvForm, setShowEnvForm] = useState(false);
  const [envForm, setEnvForm] = useState<{
    ambientTemperature: number | null;
    humidityLevel: number | null;
    airCirculation: boolean;
    weatherConditions: string;
    notes: string;
  }>({
    ambientTemperature: null,
    humidityLevel: null,
    airCirculation: false,
    weatherConditions: "",
    notes: "",
  });
  const [savingEnv, setSavingEnv] = useState(false);
  const [moistureReadings, setMoistureReadings] = useState<
    Inspection["moistureReadings"]
  >([]);
  const [showAddMoisture, setShowAddMoisture] = useState(false);
  const [moistureForm, setMoistureForm] = useState<{
    location: string;
    sketchRoomId: string | null;
    surfaceType: string;
    moistureLevel: number | null;
    depth: string;
    unit: MeterUnit | "";
    notes: string;
    isBaseline: boolean;
    isMonitoringPoint: boolean;
  }>({
    location: "",
    sketchRoomId: null,
    surfaceType: "",
    moistureLevel: null,
    depth: "Surface",
    unit: "",
    notes: "",
    isBaseline: false,
    isMonitoringPoint: false,
  });
  const [sketchRooms, setSketchRooms] = useState<
    Array<{ id: string; name: string }>
  >([]);
  const [addingMoisture, setAddingMoisture] = useState(false);
  const [generatingReport, setGeneratingReport] = useState(false);
  const [generatingDisputePack, setGeneratingDisputePack] = useState(false);
  const [affectedAreas, setAffectedAreas] = useState<
    Inspection["affectedAreas"]
  >([]);
  const [showAddAreaForm, setShowAddAreaForm] = useState(false);
  // RA-8388: a refused submit with no affected area links here with
  // ?tab=areas&addArea=1 (lib/evidence/submit-refusal.ts). Open the form so
  // the technician lands on the thing they were sent to do, not on a tab
  // with a button to find.
  useEffect(() => {
    if (typeof window === "undefined") return;
    const searchParams = new URLSearchParams(window.location.search);
    if (
      searchParams.get("tab") === "areas" &&
      searchParams.get("addArea") === "1"
    ) {
      setShowAddAreaForm(true);
    }
  }, []);
  const [areaForm, setAreaForm] = useState({
    roomZoneId: "",
    affectedAreaSqm: "",
    waterSource: "",
    timeSinceLoss: "",
    description: "",
  });
  const [areaSubmitting, setAreaSubmitting] = useState(false);
  const [editingAreaId, setEditingAreaId] = useState<string | null>(null);
  const [editAreaForm, setEditAreaForm] = useState({
    roomZoneId: "",
    affectedAreaSqm: "",
    waterSource: "",
    timeSinceLoss: "",
    description: "",
  });
  const [classForm, setClassForm] = useState({
    category: "1",
    class: "1",
    justification: "",
  });
  const [savingClass, setSavingClass] = useState(false);
  const [generatingCosts, setGeneratingCosts] = useState(false);
  const [blockedCosts, setBlockedCosts] = useState<BlockedPricing | null>(null);
  const [editingPhotoId, setEditingPhotoId] = useState<string | null>(null);
  const [photoCaptionDraft, setPhotoCaptionDraft] = useState("");
  const [checklistDialogOpen, setChecklistDialogOpen] = useState(false);
  const [selectedChecklistId, setSelectedChecklistId] = useState<string>("");
  const [applyingChecklist, setApplyingChecklist] = useState(false);
  const [shareDialogOpen, setShareDialogOpen] = useState(false);
  const [shareUrl, setShareUrl] = useState<string | null>(null);
  const [shareExpiry, setShareExpiry] = useState<string | null>(null);
  const [shareEmailed, setShareEmailed] = useState(false);
  const [shareLoading, setShareLoading] = useState(false);
  const [shareCopied, setShareCopied] = useState(false);
  // RA-6949 — per-job Restoration Pulse notification toggle.
  const [pulseSaving, setPulseSaving] = useState(false);
  // Floor Plan Underlay: auto-fetch when the workspace owns the add-on
  // (no Settings toggle). Legal flag still gates the scrape UI/API.
  const [autoFetchFloorPlan, setAutoFetchFloorPlan] = useState(false);

  const refetchSketchRooms = useCallback(async () => {
    try {
      const res = await fetch(`/api/inspections/${id}/sketches`);
      if (!res.ok) return;
      const json = (await res.json()) as {
        sketches?: Array<{
          rooms?: Array<{ id: string; name: string }>;
        }>;
      };
      const rooms = (json.sketches ?? []).flatMap((sketch) =>
        (sketch.rooms ?? []).map((room) => ({
          id: room.id,
          name: room.name,
        })),
      );
      setSketchRooms(rooms);
    } catch {
      setSketchRooms([]);
    }
  }, [id]);

  useEffect(() => {
    if (activeTab !== "overview" && activeTab !== "sketch") return;
    void refetchSketchRooms();
  }, [id, activeTab, refetchSketchRooms]);

  useEffect(() => {
    let cancelled = false;
    (async () => {
      try {
        const { isUnderlayUrlImportEnabled } = await import(
          "@/lib/sketch/underlay-import-flag"
        );
        if (!isUnderlayUrlImportEnabled()) return;
        const { FLOORPLAN_UNDERLAY_SKU } = await import(
          "@/lib/billing/floorplan-underlay-addon"
        );
        const res = await fetch("/api/addons/catalog");
        if (!res.ok) return;
        const json = (await res.json()) as { owned?: string[] };
        if (
          !cancelled &&
          Array.isArray(json.owned) &&
          json.owned.includes(FLOORPLAN_UNDERLAY_SKU)
        ) {
          setAutoFetchFloorPlan(true);
        }
      } catch {
        // Silent — tech can still fetch/upload manually on the Floor Plan tab.
      }
    })();
    return () => {
      cancelled = true;
    };
  }, []);

  // RA-7713 part 12: saved floor-plan positions (MoistureReading.mapX/mapY).
  // Memoised: the canvas re-syncs whenever this array's identity changes.
  const moistureMapPoints = useMemo(
    () => pointsFromReadings(moistureReadings),
    [moistureReadings],
  );

  // Judged as the drying sign-off judges them, so no tab can call a reading
  // dry while the sign-off holds it (RA-8804).
  const materialTargets = inspection?.dryingGoalRecord?.materialTargets;

  // Set while nobody can say which readings the server holds: a save or a
  // delete whose answer was lost may still have been done (RA-8804).
  const [readingsCheck, setReadingsCheck] = useState<"checking" | "failed" | null>(null);
  const readingEdits = useRef(0);
  const deletingReadings = useRef(new Set<string>());
  const readingsRun = useRef(0);
  // Changes sent and not yet answered, and readings still on this device. Until
  // both are clear, nothing on the page is called dry.
  const [changesPending, setChangesPending] = useState(0);
  const queuedReadings = useQueuedReadings(id);
  const readingsSettled =
    readingsCheck === null && changesPending === 0 && queuedReadings.count === 0;
  const judgedReadings = useMemo(
    () => judgeScreenReadings(moistureReadings, materialTargets, readingsSettled),
    [materialTargets, moistureReadings, readingsSettled],
  );
  // Changes nobody answered. The server may still be saving one when the list is
  // read, so an old list proves nothing until the change shows in it, or it was
  // read a good while after.
  const unanswered = useRef<
    Array<{ until: number; doneIn: (rows: typeof moistureReadings) => boolean }>
  >([]);
  const recheckLater = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const recheckReadings = async (doneIn?: (rows: typeof moistureReadings) => boolean) => {
    if (doneIn) unanswered.current.push({ until: Date.now() + LATE_SAVE_MS, doneIn });
    clearTimeout(recheckLater.current);
    // Only the newest check may answer: an older one can hold an older list.
    const run = ++readingsRun.current;
    setReadingsCheck("checking");
    try {
      for (;;) {
        const edits = readingEdits.current;
        const asked = Date.now();
        const response = await fetch(`/api/inspections/${id}`);
        if (!response.ok) throw new Error("Readings did not load");
        const rows: typeof moistureReadings = (await response.json()).inspection.moistureReadings ?? [];
        if (run !== readingsRun.current) return;
        // Something else was saved meanwhile, so this list may already be old.
        if (edits !== readingEdits.current) continue;
        setMoistureReadings(rows.filter((r) => !deletingReadings.current.has(r.id)));
        unanswered.current = unanswered.current.filter((c) => asked < c.until && !c.doneIn(rows));
        if (unanswered.current.length === 0) return setReadingsCheck(null);
        const until = Math.max(...unanswered.current.map((c) => c.until));
        recheckLater.current = setTimeout(() => void recheckReadings(), until - Date.now());
        return;
      }
    } catch {
      if (run === readingsRun.current) setReadingsCheck("failed");
    }
  };

  // A reading saved from this device or another, or on another page, makes this
  // list old: read it again when one is sent, and on coming back to the job.
  const recheckNow = useRef(recheckReadings);
  useEffect(() => {
    recheckNow.current = recheckReadings;
  });
  useEffect(() => {
    const again = () => void recheckNow.current();
    const stop = onSyncQueueChanged(again);
    window.addEventListener("focus", again);
    window.addEventListener("online", again);
    return () => {
      stop();
      window.removeEventListener("focus", again);
      window.removeEventListener("online", again);
      clearTimeout(recheckLater.current);
    };
  }, [id]);

  const fetchInspection = useCallback(async () => {
    const run = ++readingsRun.current;
    try {
      setLoading(true);
      setLoadError(null);
      const response = await fetch(`/api/inspections/${id}`);
      if (response.ok) {
        const data = await response.json();
        setInspection(data.inspection);
        setMoneyWithheld(data.moneyWithheld === true);
        setScopeItems(data.inspection.scopeItems ?? []);
        // A check begun since then has, or will have, the newer list.
        if (run === readingsRun.current) {
          setMoistureReadings(data.inspection.moistureReadings ?? []);
          if (unanswered.current.length === 0) setReadingsCheck(null);
          else void recheckNow.current();
        }
        setAffectedAreas(data.inspection.affectedAreas ?? []);
        const ed = latestEnvironmentalReading(
          data.inspection.environmentalData,
        );
        setEnvData(ed);
        if (ed) {
          setEnvForm({
            ambientTemperature: ed.ambientTemperature ?? null,
            humidityLevel: ed.humidityLevel ?? null,
            airCirculation: ed.airCirculation ?? false,
            weatherConditions: ed.weatherConditions ?? "",
            notes: ed.notes ?? "",
          });
        }
        const latestClass = data.inspection.classifications?.[0];
        if (latestClass) {
          setClassForm({
            category: String(latestClass.category).replace(/\D/g, "") || "1",
            class: String(latestClass.class).replace(/\D/g, "") || "1",
            justification: latestClass.justification ?? "",
          });
        }
      } else {
        setInspection(null);
        setLoadError(await parseApiError(response));
      }
    } catch (error) {
      console.error("Error:", error);
      setInspection(null);
      setLoadError({
        code: "NETWORK",
        message: "Could not reach the server. Check your connection and retry.",
        status: 0,
      });
    } finally {
      setLoading(false);
    }
  }, [id]);

  useEffect(() => {
    fetchInspection();
  }, [fetchInspection]);

  const refreshPhotos = useCallback(async () => {
    try {
      const response = await fetch(`/api/inspections/${id}/photos`, { cache: "no-store" });
      if (!response.ok) return;
      const data = await response.json();
      if (!Array.isArray(data.photos)) return;
      setInspection((prev) => prev?.id === id ? { ...prev, photos: data.photos } : prev);
    } catch {
      // The queued copy remains available for another read or manual retry.
    }
  }, [id]);

  useEffect(() => {
    if (activeTab === "photos" && !loading) void refreshPhotos();
  }, [activeTab, loading, refreshPhotos]);

  const handleDeletePhoto = async (photoId: string) => {
    const ok = await confirm.ask({
      title: "Delete photo?",
      confirmLabel: "Delete",
      destructive: true,
    });
    if (!ok) return;
    try {
      const res = await fetch(
        `/api/inspections/${inspection!.id}/photos/${photoId}`,
        { method: "DELETE" },
      );
      if (!res.ok) throw new Error("Failed to delete");
      setInspection((prev) =>
        prev
          ? { ...prev, photos: prev.photos.filter((p) => p.id !== photoId) }
          : prev,
      );
      toast.success("Photo deleted");
    } catch {
      toast.error("Failed to delete photo");
    }
  };

  const handleSavePhotoCaption = async (photoId: string) => {
    try {
      const res = await fetch(
        `/api/inspections/${inspection!.id}/photos/${photoId}`,
        {
          method: "PATCH",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            location: photoCaptionDraft || null,
            description: photoCaptionDraft || null,
          }),
        },
      );
      if (!res.ok) throw new Error("Failed to update");
      const data = await res.json();
      setInspection((prev) =>
        prev
          ? {
              ...prev,
              photos: prev.photos.map((p) =>
                p.id === photoId ? { ...p, ...data.photo } : p,
              ),
            }
          : prev,
      );
      setEditingPhotoId(null);
      toast.success("Caption saved");
    } catch {
      toast.error("Failed to save caption");
    }
  };

  const persistClassification = async (input: {
    category: string;
    class: string;
    justification?: string;
    confidence?: number;
  }) => {
    const res = await fetch(`/api/inspections/${id}/classification`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        category: String(input.category).replace(/\D/g, "").slice(0, 1) || "1",
        class: String(input.class).replace(/\D/g, "").slice(0, 1) || "1",
        justification: input.justification,
        confidence: input.confidence,
      }),
    });
    const data = await res.json();
    if (!res.ok) {
      throw new Error(
        data.error?.message ?? apiErrorMessage(data) ?? "Failed to save classification",
      );
    }
    setInspection((prev) =>
      prev
        ? {
            ...prev,
            classifications: [
              data.classification,
              ...prev.classifications.filter(
                (c) => c.id !== data.classification.id,
              ),
            ],
            claimType: prev.claimType ?? "WATER",
          }
        : prev,
    );
  };

  const handleSaveClassification = async () => {
    setSavingClass(true);
    try {
      await persistClassification({
        category: classForm.category,
        class: classForm.class,
        justification: classForm.justification || undefined,
      });
      toast.success("Classification saved");
    } catch (err) {
      toast.error(
        err instanceof Error ? err.message : "Failed to save classification",
      );
    } finally {
      setSavingClass(false);
    }
  };

  const handleGenerateCosts = async () => {
    setGeneratingCosts(true);
    try {
      const res = await fetch(`/api/inspections/${id}/cost-estimates`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ replace: true }),
      });
      const data = await res.json();
      // RA-8281 (B2): a rate that is not set is shown line by line. Nothing
      // was saved, so the saved estimate and the status stay as they are.
      const blocked = readBlockedPricing(data);
      setBlockedCosts(blocked);
      if (blocked) return;
      if (!res.ok) {
        throw new Error(apiErrorMessage(data) ?? "Failed to generate costs");
      }
      setInspection((prev) =>
        prev
          ? {
              ...prev,
              costEstimates: data.costEstimates,
              status:
                prev.status === "SCOPED" || prev.status === "CLASSIFIED"
                  ? "ESTIMATED"
                  : prev.status,
            }
          : prev,
      );
      toast.success(
        `Generated ${data.costEstimates.length} cost line${data.costEstimates.length === 1 ? "" : "s"}`,
      );
    } catch (err) {
      toast.error(
        err instanceof Error ? err.message : "Failed to generate costs",
      );
    } finally {
      setGeneratingCosts(false);
    }
  };

  const handleUpdateArea = async (areaId: string) => {
    if (!editAreaForm.roomZoneId.trim() || !editAreaForm.waterSource.trim()) {
      toast.error("Room and water source are required");
      return;
    }
    setAreaSubmitting(true);
    try {
      const res = await fetch(
        `/api/inspections/${id}/affected-areas/${areaId}`,
        {
          method: "PATCH",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            roomZoneId: editAreaForm.roomZoneId,
            affectedAreaSqm: editAreaForm.affectedAreaSqm
              ? parseFloat(editAreaForm.affectedAreaSqm)
              : undefined,
            waterSource: editAreaForm.waterSource,
            timeSinceLoss: editAreaForm.timeSinceLoss
              ? parseFloat(editAreaForm.timeSinceLoss)
              : null,
            description: editAreaForm.description || null,
          }),
        },
      );
      const data = await res.json();
      if (!res.ok) {
        throw new Error(
          data.error?.message ?? apiErrorMessage(data) ?? "Failed to update area",
        );
      }
      setAffectedAreas((prev) =>
        prev.map((a) => (a.id === areaId ? { ...a, ...data.affectedArea } : a)),
      );
      setEditingAreaId(null);
      toast.success("Area updated");
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Failed to update area");
    } finally {
      setAreaSubmitting(false);
    }
  };

  const handleShareWithClient = async () => {
    if (!inspection) return;
    setShareLoading(true);
    setShareDialogOpen(true);
    try {
      // RA-7634: revocable, expiring ClientPortalAccount link (emailed to the
      // client), not the retired non-revocable HMAC link maker.
      const res = await fetch(
        `/api/inspections/${inspection.id}/client-portal-link`,
        { method: "POST" },
      );
      const data = await res.json().catch(() => null);
      if (res.ok && data?.data?.url) {
        setShareUrl(data.data.url);
        setShareEmailed(data.data.emailed === true);
        setShareExpiry(
          new Date(data.data.expiresAt).toLocaleDateString("en-AU", {
            day: "2-digit",
            month: "short",
            year: "numeric",
          }),
        );
      } else {
        toast.error(
          data?.error?.message ?? "Failed to send the client portal link",
        );
        setShareDialogOpen(false);
      }
    } catch {
      toast.error("Failed to send the client portal link");
      setShareDialogOpen(false);
    } finally {
      setShareLoading(false);
    }
  };

  const handleCopyShareUrl = () => {
    if (!shareUrl) return;
    navigator.clipboard.writeText(shareUrl).then(() => {
      setShareCopied(true);
      setTimeout(() => setShareCopied(false), 2000);
    });
  };

  // RA-6949 — flip the per-job Pulse kill switch via the inspection PATCH idiom.
  const handleTogglePulse = async (next: boolean) => {
    if (!inspection) return;
    setPulseSaving(true);
    try {
      const res = await fetch(`/api/inspections/${inspection.id}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ pulseEnabled: next }),
      });
      if (!res.ok) throw new Error("patch failed");
      setInspection({ ...inspection, pulseEnabled: next });
      toast.success(
        next
          ? "Automatic client updates turned on"
          : "Automatic client updates turned off",
      );
    } catch {
      toast.error("Could not update client notification setting");
    } finally {
      setPulseSaving(false);
    }
  };

  const applyChecklist = async () => {
    if (!selectedChecklistId) return;
    setApplyingChecklist(true);
    try {
      const res = await fetch(`/api/inspections/${id}/apply-checklist`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ checklistId: selectedChecklistId }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(apiErrorMessage(data) || "Failed to apply checklist");
      toast.success(
        `Added ${data.added} scope item${data.added !== 1 ? "s" : ""}${data.skipped > 0 ? ` (${data.skipped} already existed)` : ""}`,
      );
      setChecklistDialogOpen(false);
      setSelectedChecklistId("");
      fetchInspection();
    } catch (err) {
      toast.error(
        err instanceof Error ? err.message : "Failed to apply checklist",
      );
    } finally {
      setApplyingChecklist(false);
    }
  };

  const calcDewPoint = (temp: number, humidity: number) =>
    Math.round((temp - (100 - humidity) / 5) * 10) / 10;

  const handleEnvSave = async () => {
    if (envForm.ambientTemperature == null || envForm.humidityLevel == null) {
      toast.error("Enter temperature and humidity before saving");
      return;
    }
    setSavingEnv(true);
    try {
      const dewPoint = calcDewPoint(
        envForm.ambientTemperature,
        envForm.humidityLevel,
      );
      const res = await fetch(
        `/api/inspections/${inspection!.id}/environmental`,
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ ...envForm, dewPoint }),
        },
      );
      const data = await res.json();
      if (!res.ok) throw new Error(apiErrorMessage(data) ?? "Failed to save environmental data");
      setEnvData(data.environmentalData);
      setShowEnvForm(false);
      toast.success("Environmental data saved");
    } catch (err: unknown) {
      toast.error(err instanceof Error ? err.message : "Failed to save");
    } finally {
      setSavingEnv(false);
    }
  };

  const handleAddMoisture = async () => {
    if (moistureForm.moistureLevel == null) {
      toast.error("Enter a moisture level before adding the reading");
      return;
    }
    setAddingMoisture(true);
    setChangesPending((n) => n + 1);
    const known = new Set(moistureReadings.map((r) => r.id));
    const sent = moistureForm;
    let answered = false;
    try {
      const sketchRoomId =
        moistureForm.sketchRoomId &&
        moistureForm.sketchRoomId !== "__not_on_plan__"
          ? moistureForm.sketchRoomId
          : null;
      const res = await fetch(`/api/inspections/${inspection!.id}/moisture`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          ...moistureForm,
          unit: moistureForm.unit || undefined,
          sketchRoomId,
        }),
      });
      answered = gaveAnswer(res);
      const data = await res.json();
      if (!res.ok) throw new Error(apiErrorMessage(data) ?? "Failed to save moisture reading");
      readingEdits.current += 1;
      setMoistureReadings((prev) => [
        ...prev.filter((r) => r.id !== data.moistureReading.id),
        data.moistureReading,
      ]);
      setMoistureForm({
        location: "",
        sketchRoomId: null,
        surfaceType: "",
        moistureLevel: null,
        depth: "Surface",
        unit: "",
        notes: "",
        isBaseline: false,
        isMonitoringPoint: false,
      });
      setShowAddMoisture(false);
      toast.success("Reading added");
    } catch (err: unknown) {
      toast.error(err instanceof Error ? err.message : "Failed to add reading");
      // It may have been saved all the same.
      void recheckReadings(
        answered
          ? undefined
          : (rows) =>
              rows.some(
                (r) =>
                  !known.has(r.id) &&
                  r.location.trim() === sent.location.trim() &&
                  r.moistureLevel === sent.moistureLevel,
              ),
      );
    } finally {
      setChangesPending((n) => n - 1);
      setAddingMoisture(false);
    }
  };

  const handleDeleteMoisture = async (readingId: string) => {
    const position = moistureReadings.findIndex((r) => r.id === readingId);
    const removed = moistureReadings[position];
    if (!removed) return;
    const without = () => setMoistureReadings((prev) => prev.filter((r) => r.id !== readingId));
    deletingReadings.current.add(readingId);
    setChangesPending((n) => n + 1);
    without();
    // Only this one goes back: readings added since the page loaded stay.
    const putBack = (answered: boolean) => {
      deletingReadings.current.delete(readingId);
      setMoistureReadings((prev) =>
        prev.some((r) => r.id === readingId)
          ? prev
          : [...prev.slice(0, position), removed, ...prev.slice(position)],
      );
      toast.error("Failed to delete reading");
      // It may have been deleted all the same.
      void recheckReadings(answered ? undefined : (rows) => !rows.some((r) => r.id === readingId));
    };
    try {
      const res = await fetch(
        `/api/inspections/${inspection!.id}/moisture/${readingId}`,
        { method: "DELETE" },
      );
      if (!res.ok) return putBack(gaveAnswer(res));
      deletingReadings.current.delete(readingId);
      readingEdits.current += 1;
      without();
    } catch {
      putBack(false);
    } finally {
      setChangesPending((n) => n - 1);
    }
  };

  async function performGenerateReport() {
    setGeneratingReport(true);
    try {
      const res = await fetch(
        `/api/inspections/${inspection!.id}/report?format=pdf`,
      );
      if (!res.ok) {
        throw new Error(
          await failedResponseMessage(res, "Report generation failed"),
        );
      }
      const contentType = res.headers.get("content-type") ?? "";
      const blob = await res.blob();
      const url = URL.createObjectURL(blob);
      const a = document.createElement("a");
      a.href = url;
      const ext = contentType.includes("pdf")
        ? "pdf"
        : contentType.includes("sheet") || contentType.includes("excel")
          ? "xlsx"
          : "pdf";
      a.download = `nir-report-${inspection!.id}.${ext}`;
      document.body.appendChild(a);
      a.click();
      a.remove();
      URL.revokeObjectURL(url);
    } catch (err) {
      console.error("Report generation error:", err);
      toast.error(
        err instanceof Error ? err.message : "Failed to generate report",
      );
    } finally {
      setGeneratingReport(false);
    }
  }

  // T13: USER-role technicians must verify engagement-time credentials
  // (rule 28) before generating an IICRC-cited report. ADMIN/MANAGER bypass.
  async function handleGenerateReport() {
    if (session?.user?.role !== "USER") {
      return performGenerateReport();
    }
    try {
      const res = await fetch("/api/authorisations/most-recent");
      const data = await res.json().catch(() => ({ row: null }));
      const verifiedAt = data?.row?.verifiedAt;
      const ageOk =
        verifiedAt &&
        Date.now() - new Date(verifiedAt).getTime() < 90 * 24 * 60 * 60 * 1000;
      if (ageOk) {
        return performGenerateReport();
      }
    } catch {
      // network failure → fall through to modal so user can re-attest
    }
    setLicenceModalOpen(true);
  }

  async function handleGenerateDisputePack() {
    if (!inspection) return;
    setGeneratingDisputePack(true);
    try {
      const res = await fetch(
        `/api/inspections/${inspection.id}/dispute-pack`,
        { method: "POST" },
      );
      if (!res.ok) {
        throw new Error(
          await failedResponseMessage(res, "Dispute pack generation failed"),
        );
      }
      const blob = await res.blob();
      const url = URL.createObjectURL(blob);
      const a = document.createElement("a");
      a.href = url;
      a.download = `dispute-pack-${inspection.inspectionNumber}.pdf`;
      document.body.appendChild(a);
      a.click();
      a.remove();
      URL.revokeObjectURL(url);
      toast.success("Dispute Defence Pack downloaded");
    } catch (err) {
      console.error("Dispute pack generation error:", err);
      toast.error(
        err instanceof Error ? err.message : "Failed to generate dispute pack",
      );
    } finally {
      setGeneratingDisputePack(false);
    }
  }

  async function handleAddArea() {
    if (!inspection) return;
    if (!areaForm.roomZoneId.trim()) {
      toast.error("Room / Zone ID is required");
      return;
    }
    const sqm = parseFloat(areaForm.affectedAreaSqm);
    if (!sqm || sqm <= 0) {
      toast.error("Affected area must be greater than 0");
      return;
    }
    if (!areaForm.waterSource.trim()) {
      toast.error("Water source is required");
      return;
    }
    setAreaSubmitting(true);
    try {
      const res = await fetch(
        `/api/inspections/${inspection.id}/affected-areas`,
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            roomZoneId: areaForm.roomZoneId.trim(),
            affectedAreaSqm: sqm,
            waterSource: areaForm.waterSource.trim(),
            timeSinceLoss: areaForm.timeSinceLoss
              ? parseFloat(areaForm.timeSinceLoss)
              : null,
            description: areaForm.description || null,
          }),
        },
      );
      if (!res.ok) {
        throw new Error(await failedResponseMessage(res, "Failed to add area"));
      }
      const data = await res.json();
      setAffectedAreas((prev) => [...prev, data.affectedArea]);
      setAreaForm({
        roomZoneId: "",
        affectedAreaSqm: "",
        waterSource: "",
        timeSinceLoss: "",
        description: "",
      });
      setShowAddAreaForm(false);
      toast.success("Area added");
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Failed to add area");
    } finally {
      setAreaSubmitting(false);
    }
  }

  async function handleDeleteArea(areaId: string) {
    if (!inspection) return;
    try {
      const res = await fetch(
        `/api/inspections/${inspection.id}/affected-areas/${areaId}`,
        { method: "DELETE" },
      );
      if (!res.ok) throw new Error("Delete failed");
      setAffectedAreas((prev) => prev.filter((a) => a.id !== areaId));
      toast.success("Area removed");
    } catch {
      toast.error("Failed to delete area");
    }
  }

  // Spinner only for the first load (or a different job). A refetch after a
  // save keeps the page mounted; swapping it for a spinner collapsed the
  // layout and threw the technician back to the top of the page.
  if (loading && (!inspection || inspection.id !== id)) {
    return (
      <div className="flex items-center justify-center py-20">
        <Loader2 className="animate-spin text-brand-harbour-500" size={32} />
      </div>
    );
  }

  if (loadError || !inspection) {
    return (
      <DetailLoadErrorPanel
        resourceLabel="inspection"
        error={loadError}
        backHref="/dashboard/inspections"
        backLabel="Back to inspections"
        onRetry={() => void fetchInspection()}
      />
    );
  }

  const classification = inspection.classifications?.[0];
  const totalCost = inspection.costEstimates.reduce(
    (sum, c) => sum + c.total,
    0,
  );
  const isAdmin = session?.user?.role === "ADMIN";
  // D-028: the assigned technician records field data; deleting readings and
  // the client progress-update toggle stay with the job owner and managers,
  // and the dispute pack with the owner only. The routes enforce this; the
  // page stops offering them.
  const ownerActions = canUseOwnerJobActions({
    role: session?.user?.role,
    callerId: session?.user?.id,
    ownerId: inspection.userId,
  });
  const disputePackAction = canGenerateDisputePack({
    callerId: session?.user?.id,
    ownerId: inspection.userId,
  });
  const showMoistureTabs = moistureReadingsRequired(
    inspection.claimType as IicrcClaimType | null | undefined,
  );
  const canSignOff = inspectionStatusAllowsSignOff(inspection.status);
  const canGenerateInvoice =
    (inspection.status === "SUBMITTED" && Boolean(inspection.signedAt)) ||
    inspection.status === "IN_BILLING";
  const canGenerateReport = inspectionStatusAllowsNirReport(inspection.status);

  const TABS: {
    key: Tab;
    label: string;
    icon: React.ElementType;
    count?: number;
  }[] = [
    { key: "overview", label: "Overview", icon: ClipboardCheck },
    { key: "environmental", label: "Environmental", icon: Thermometer },
    ...(showMoistureTabs
      ? [
          {
            key: "moisture" as Tab,
            label: "Moisture",
            icon: Droplets,
            count: moistureReadings.length,
          },
          { key: "moisture-map" as Tab, label: "Moisture Map", icon: Map },
        ]
      : []),
    { key: "sketch", label: "Floor Plan", icon: PenLine },
    {
      key: "areas",
      label: "Affected Areas",
      icon: AlertTriangle,
      count: affectedAreas.length,
    },
    {
      key: "classification",
      label: "Classification",
      icon: Shield,
      count: inspection.classifications.length,
    },
    {
      key: "scope",
      label: "Scope Items",
      icon: Layers,
      count: scopeItems.length,
    },
    {
      key: "costs",
      label: "Cost Estimates",
      icon: DollarSign,
      count: inspection.costEstimates.length,
    },
    {
      key: "photos",
      label: "Photos",
      icon: Camera,
      count: inspection.photos.length,
    },
    { key: "activity", label: "Activity", icon: History },
    { key: "insurer", label: "Insurer Profile", icon: Building2 },
    // RA-7031 (RA-1132i): flag-gated; hidden unless NEXT_PUBLIC_LIVE_TEACHER is on.
    ...(isLiveTeacherEnabled()
      ? [
          {
            key: "live-teacher" as Tab,
            label: "Live Teacher",
            icon: Mic,
          },
        ]
      : []),
  ];

  const PRIMARY_SECTION_TABS = new Set<Tab>([
    "overview",
    "sketch",
    "photos",
    "classification",
    "scope",
    "insurer",
    ...(showMoistureTabs ? (["moisture"] as Tab[]) : []),
  ]);
  const ADVANCED_SECTION_TABS = new Set<Tab>([
    "environmental",
    "moisture-map",
    "areas",
    "costs",
    "activity",
    ...(isLiveTeacherEnabled() ? (["live-teacher"] as Tab[]) : []),
  ]);

  const visibleTabs = TABS.filter(
    (tab) =>
      PRIMARY_SECTION_TABS.has(tab.key) ||
      moreSectionsOpen ||
      tab.key === activeTab,
  );

  const isManagerOps =
    session?.user?.role === "ADMIN" || session?.user?.role === "MANAGER";

  return (
    <div className="mx-auto max-w-9xl space-y-5 pb-10">
      <confirm.Mount />
      {/* Header */}
      <header className={cn(INSPECTION_HUB_CARD, "p-4 sm:p-5 space-y-4")}>
        <div className="flex items-start gap-3 sm:gap-4">
          <button
            onClick={() => router.push("/dashboard/inspections")}
            aria-label="Back to inspections"
            className="p-2 rounded-lg hover:bg-neutral-100 dark:hover:bg-slate-800 transition-colors shrink-0 focus-visible:ring-2 focus-visible:ring-brand-harbour-500 focus-visible:outline-none"
          >
            <ArrowLeft size={20} aria-hidden="true" />
          </button>
          <div className="flex-1 min-w-0 space-y-3">
            <div className="flex flex-wrap items-center gap-2 sm:gap-3">
              <h1 className="text-xl sm:text-2xl font-bold text-neutral-900 dark:text-white tracking-tight">
                {inspection.jobNumber ?? inspection.inspectionNumber}
              </h1>
              {classification && (
                <span className="px-2.5 py-1 rounded-full text-xs font-semibold bg-warning-subtle text-warning-subtle-foreground">
                  Category {classification.category} / Class{" "}
                  {classification.class}
                </span>
              )}
              <span className="px-2.5 py-1 rounded-full text-xs font-medium bg-neutral-100 dark:bg-slate-800 text-neutral-600 dark:text-slate-300">
                {formatWorkflowStatusLabel(inspection.status)}
              </span>
            </div>
            {inspection.jobNumber && (
              <p className="text-xs text-neutral-500 dark:text-slate-400">
                Inspection {inspection.inspectionNumber}
              </p>
            )}
            <div className="flex flex-wrap items-center gap-x-4 gap-y-2 text-sm text-neutral-600 dark:text-slate-400">
              <span className="flex items-center gap-1.5 min-w-0">
                <MapPin size={14} className="shrink-0" aria-hidden="true" />
                <span className="truncate">
                  {inspection.propertyAddress} ({inspection.propertyPostcode})
                </span>
              </span>
              {inspection.technicianName && (
                <span className="flex items-center gap-1.5">
                  <User size={14} aria-hidden="true" />
                  {decodeDisplayText(inspection.technicianName)}
                </span>
              )}
              {(session?.user?.role === "ADMIN" ||
                session?.user?.role === "MANAGER") && (
                <AssignTechnician
                  inspectionId={inspection.id}
                  technicianId={inspection.technicianId ?? null}
                  onAssigned={(technicianId) =>
                    setInspection((prev) =>
                      prev ? { ...prev, technicianId } : prev,
                    )
                  }
                />
              )}
              <span className="flex items-center gap-1.5">
                <Calendar size={14} aria-hidden="true" />
                {formatAttendanceDateEnAu(inspection.inspectionDate) ??
                  ATTENDANCE_NOT_RECORDED_LABEL}
              </span>
            </div>
          </div>
        </div>

        <div className="flex flex-wrap items-center gap-2 pt-3 border-t border-neutral-200/80 dark:border-slate-700/60">
          {canGenerateReport && (
            <Button
              size="sm"
              onClick={handleGenerateReport}
              disabled={generatingReport}
              className="gap-1.5 bg-brand-harbour-600 hover:bg-brand-harbour-700"
            >
              {generatingReport ? (
                <>
                  <Loader2 className="h-4 w-4 animate-spin" />
                  Generating…
                </>
              ) : (
                <>
                  <FileDown className="h-4 w-4" />
                  Generate NIR Report
                </>
              )}
            </Button>
          )}
          <ExportPdfButton inspectionId={inspection.id} />
          {disputePackAction &&
            inspectionStatusAllowsDisputePack(inspection.status) && (
            <Button
              variant="outline"
              size="sm"
              onClick={handleGenerateDisputePack}
              disabled={generatingDisputePack}
              className="gap-1.5 border-amber-500/60 text-amber-800 dark:text-amber-300 hover:bg-amber-50 dark:hover:bg-amber-950/30"
            >
              {generatingDisputePack ? (
                <Loader2 className="h-4 w-4 animate-spin" />
              ) : (
                <Shield className="h-4 w-4" />
              )}
              {generatingDisputePack ? "Generating…" : "Dispute Defence Pack"}
            </Button>
          )}
          <span
            className="hidden sm:block w-px h-6 bg-neutral-200 dark:bg-slate-700 mx-0.5"
            aria-hidden="true"
          />
          {!moneyWithheld && (
            <Button
              variant="outline"
              size="sm"
              onClick={handleShareWithClient}
              disabled={shareLoading}
              className="gap-1.5"
            >
              Send to Client
            </Button>
          )}
          <Button variant="outline" size="sm" className="gap-1.5" asChild>
            <Link href={`/dashboard/inspections/${inspection.id}/voice`}>
              <Mic className="h-4 w-4" />
              Voice Copilot
            </Link>
          </Button>
          <Button variant="outline" size="sm" className="gap-1.5" asChild>
            <Link href={`/dashboard/inspections/${inspection.id}/contents`}>
              <Package className="h-4 w-4" />
              Contents
            </Link>
          </Button>
          {/* RA-8081: per-job pages that had no link anywhere */}
          <Button variant="outline" size="sm" asChild>
            <Link href={`/dashboard/inspections/${inspection.id}/print`}>
              Print
            </Link>
          </Button>
          <Button variant="outline" size="sm" asChild>
            <Link href={`/dashboard/inspections/${inspection.id}/monitoring`}>
              Monitoring
            </Link>
          </Button>
          <Button variant="outline" size="sm" asChild>
            <Link href={`/dashboard/inspections/${inspection.id}/audit`}>
              Audit trail
            </Link>
          </Button>
          <Button variant="outline" size="sm" asChild>
            <Link
              href={`/dashboard/inspections/${inspection.id}/sketch-preview`}
            >
              Homeowner sketch view
            </Link>
          </Button>
          {canGenerateInvoice && (
            <Button
              variant="outline"
              size="sm"
              className="gap-1.5 sm:ml-auto border-brand-harbour-500/50 text-brand-harbour-700 dark:text-brand-harbour-300"
              asChild
            >
              <Link href={`/dashboard/inspections/${inspection.id}/invoice`}>
                <Receipt className="h-4 w-4" />
                Generate Invoice
              </Link>
            </Button>
          )}
        </div>

          {/* Share Dialog */}
          <Dialog open={shareDialogOpen} onOpenChange={setShareDialogOpen}>
            <DialogContent className="max-w-md">
              <DialogHeader>
                <DialogTitle>Send to Client</DialogTitle>
              </DialogHeader>
              <div className="py-2" aria-live="polite" aria-atomic="true">
                {shareLoading ? (
                  <div
                    role="status"
                    aria-label="Generating client portal link"
                    className="flex items-center justify-center py-4"
                  >
                    <Loader2
                      className="animate-spin text-brand-harbour-500"
                      size={24}
                      aria-hidden="true"
                    />
                    <span className="sr-only">
                      Generating client portal link…
                    </span>
                  </div>
                ) : shareUrl ? (
                  <div className="space-y-3">
                    <p className="text-sm text-neutral-600 dark:text-slate-300">
                      {shareEmailed
                        ? "Portal link emailed to the client"
                        : "The email did not go out — copy the link below and send it to the client yourself"}
                      {`. Valid until ${shareExpiry}.`}
                    </p>
                    <div className="flex items-center gap-2">
                      <input
                        readOnly
                        value={shareUrl}
                        aria-label="Client portal link"
                        className="flex-1 px-3 py-2 text-xs rounded-lg border border-neutral-200 dark:border-slate-700 bg-neutral-50 dark:bg-slate-800"
                      />
                      <Button size="sm" onClick={handleCopyShareUrl}>
                        {shareCopied ? "Copied!" : "Copy"}
                      </Button>
                    </div>
                  </div>
                ) : null}
              </div>
              {/* RA-6949 — per-job Restoration Pulse kill switch. Default OFF;
                  the firm opts a job in before any automated update is sent. */}
              {ownerActions && (
                <div className="mt-2 pt-3 border-t border-neutral-200 dark:border-slate-700">
                  <label className="flex items-start gap-3 cursor-pointer">
                    <input
                      type="checkbox"
                      checked={inspection.pulseEnabled}
                      disabled={pulseSaving}
                      onChange={(e) => handleTogglePulse(e.target.checked)}
                      className="mt-0.5 h-4 w-4 rounded border-neutral-300 text-brand-harbour-600 focus-visible:ring-2 focus-visible:ring-brand-harbour-500"
                      aria-label={PULSE_JOB_TOGGLE_LABEL}
                    />
                    <span className="text-sm">
                      <span className="font-medium text-neutral-800 dark:text-slate-200">
                        {PULSE_JOB_TOGGLE_LABEL}
                      </span>
                      <span className="block text-xs text-neutral-600 dark:text-slate-400">
                        {PULSE_JOB_TOGGLE_HINT}
                      </span>
                    </span>
                  </label>
                </div>
              )}
            </DialogContent>
          </Dialog>
      </header>

      <section className={cn(INSPECTION_HUB_CARD, "p-3 sm:p-4 space-y-3")}>
        <p className="text-[11px] font-semibold uppercase tracking-wider text-neutral-600 dark:text-slate-400 px-0.5">
          Quick navigation
        </p>
        <InspectionWorkflowStrip
          inspectionId={inspection.id}
          status={inspection.status}
          reportId={inspection.reportId}
          clientId={inspection.clientId}
        />
        <InspectionWorkspaceLinks
          inspectionId={inspection.id}
          clientId={inspection.clientId}
          reportId={inspection.reportId}
          showCompletenessInbox={isManagerOps}
        />
      </section>

      <section className="grid gap-4 lg:grid-cols-3 items-stretch">
        <ClaimContextBanner inspectionId={inspection.id} />
        <JobAppointmentsPanel inspectionId={inspection.id} />
        <FieldAssistPanel inspectionId={inspection.id} />
      </section>

      <section className={cn(INSPECTION_HUB_CARD, "p-4 sm:p-5 space-y-3")}>
        <h2 className="text-[11px] font-semibold uppercase tracking-wider text-neutral-600 dark:text-slate-400">
          Job progress
        </h2>
        <StatusTimeline currentStatus={inspection.status} />
      </section>

      <CarsiTrainingPanel claimType={inspection.claimType} />
      <RoomObservationsPanel inspectionId={inspection.id} />
      <NextServicePanel inspectionId={inspection.id} />

      <InspectionEvidenceReadinessPanel
        claimType={inspection.claimType}
        status={inspection.status}
        photosCount={inspection.photos.length}
        moistureReadingsCount={moistureReadings.length}
        affectedAreasCount={affectedAreas.length}
        classificationsCount={inspection.classifications.length}
        selectedScopeItemsCount={scopeItems.filter((s) => s.isSelected).length}
        costEstimateCount={inspection.costEstimates.length}
        totalCost={totalCost}
        onSelectTab={(tab) => setActiveTab(tab as InspectionEvidenceTab)}
        requiredEvidence={requiredEvidence}
      />

      <section
        className={cn(
          INSPECTION_HUB_CARD,
          "p-4 flex flex-wrap items-center gap-2 sm:gap-3",
        )}
      >
        <Button size="sm" className="gap-2 bg-brand-harbour-600 hover:bg-brand-harbour-700" asChild>
          <Link href={`/dashboard/inspections/${inspection.id}/capture`}>
            <Camera className="h-4 w-4" />
            Open Guided Capture
          </Link>
        </Button>
        <Button
          type="button"
          variant="outline"
          size="sm"
          className="gap-2"
          onClick={() => setActiveTab("photos")}
        >
          <Upload className="h-4 w-4" />
          Upload photos
        </Button>
      </section>

      {/* Field evidence checklist is always available; sign-off only when ready. */}
      <div className="space-y-3" aria-label="Inspection completion">
        {canSignOff && (
          <InspectionSignOff
            inspectionId={inspection.id}
            inspectionNumber={inspection.inspectionNumber}
            signedAt={inspection.signedAt}
            signedByName={inspection.signedByName}
            onSigned={() => fetchInspection()}
          />
        )}
        <FieldEvidenceChecklistPanel
          inspectionId={inspection.id}
          onRequiredProgress={setRequiredEvidence}
        />
      </div>

      {/* SP-A close-job Sidekick card. Renders while the inspection is in
          its pre-close billing state, and stays mounted in its locked
          terminal state once `completedAt` is set. */}
      {(inspection.status === "IN_BILLING" || inspection.completedAt) && (
        <CloseJobPrompt
          inspectionId={inspection.id}
          inspectionNumber={inspection.inspectionNumber}
          completedAt={inspection.completedAt}
          closeSummary={inspection.closeSummary}
          summaryWithheld={moneyWithheld}
          onClosed={() => fetchInspection()}
        />
      )}

      {(inspection.status === "CLOSED" ||
        inspection.handoverCompletedAt ||
        inspection.handoverPackageStorageKey) && (
        <HandoverPackagePanel
          inspectionId={inspection.id}
          inspectionNumber={inspection.inspectionNumber}
          status={inspection.status}
          handoverCompletedAt={inspection.handoverCompletedAt}
          handoverPackageStorageKey={inspection.handoverPackageStorageKey}
          onHandedOver={() => fetchInspection()}
        />
      )}

      <ReopenInspectionPrompt
        inspectionId={inspection.id}
        inspectionNumber={inspection.inspectionNumber}
        status={inspection.status}
        isAdmin={isAdmin}
        errorIcon={<AlertTriangle className="h-4 w-4" aria-hidden="true" />}
        loadingIcon={
          <Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" />
        }
        reopenIcon={<RotateCcw className="h-4 w-4" aria-hidden="true" />}
        onReopened={() => fetchInspection()}
      />

      {/* Captures still on this device, whichever tab is open (RA-7968) */}
      <EvidenceQueueRecovery inspectionId={inspection.id} onSynced={() => void refreshPhotos()} />

      {/* Tabs */}
      <section className={cn(INSPECTION_HUB_CARD, "overflow-hidden")}>
      <div
        role="tablist"
        aria-label="Inspection sections"
        className="flex gap-0.5 overflow-x-auto px-2 pt-2 pb-0 border-b border-neutral-200/80 dark:border-slate-700/60 bg-neutral-50/80 dark:bg-slate-950/40"
      >
        {visibleTabs.map((tab) => (
          <button
            key={tab.key}
            role="tab"
            aria-selected={activeTab === tab.key}
            aria-controls={`tabpanel-${tab.key}`}
            id={`tab-${tab.key}`}
            onClick={() => {
              setActiveTab(tab.key);
              if (ADVANCED_SECTION_TABS.has(tab.key)) {
                setMoreSectionsOpen(true);
              }
            }}
            className={cn(
              "flex items-center gap-1.5 px-3 py-2.5 text-sm font-medium rounded-t-md whitespace-nowrap transition-all border-b-2 -mb-px focus-visible:ring-2 focus-visible:ring-brand-harbour-500 focus-visible:outline-none",
              activeTab === tab.key
                ? "border-brand-harbour-500 text-brand-harbour-700 dark:text-brand-harbour-300 bg-white dark:bg-slate-900/60"
                : "border-transparent text-neutral-600 dark:text-slate-400 hover:text-neutral-800 dark:hover:text-slate-200 hover:bg-white/60 dark:hover:bg-slate-900/30",
            )}
          >
            <tab.icon size={16} aria-hidden="true" />
            {tab.label}
            {tab.count !== undefined && (
              <span
                aria-label={`${tab.count} items`}
                className={cn(
                  "px-1.5 py-0.5 rounded-full text-xs",
                  activeTab === tab.key
                    ? "bg-brand-harbour-100 dark:bg-brand-harbour-900/30 text-brand-harbour-600"
                    : "bg-neutral-100 dark:bg-slate-800 text-neutral-600 dark:text-neutral-500",
                )}
              >
                {tab.count}
              </span>
            )}
          </button>
        ))}
        {TABS.some((t) => ADVANCED_SECTION_TABS.has(t.key)) && (
          <button
            type="button"
            role="tab"
            aria-selected={false}
            aria-expanded={moreSectionsOpen}
            onClick={() => setMoreSectionsOpen((v) => !v)}
            className="flex items-center gap-1.5 px-3 py-2 text-sm font-medium rounded-t-lg whitespace-nowrap transition-all border-b-2 border-transparent text-neutral-600 dark:text-slate-400 hover:text-neutral-700 dark:hover:text-slate-300 hover:bg-neutral-50 dark:hover:bg-slate-800/50 focus-visible:ring-2 focus-visible:ring-brand-harbour-500 focus-visible:outline-none"
          >
            <ListChecks size={16} aria-hidden="true" />
            {moreSectionsOpen ? "Fewer sections" : "More sections"}
          </button>
        )}
        <Link
          href={`/dashboard/inspections/${inspection.id}/contents`}
          role="tab"
          aria-selected={false}
          className="flex items-center gap-1.5 px-3 py-2 text-sm font-medium rounded-t-lg whitespace-nowrap transition-all border-b-2 border-transparent text-neutral-600 dark:text-slate-400 hover:text-neutral-700 dark:hover:text-slate-300 hover:bg-neutral-50 dark:hover:bg-slate-800/50 focus-visible:ring-2 focus-visible:ring-brand-harbour-500 focus-visible:outline-none"
        >
          <Package size={16} aria-hidden="true" />
          Contents
        </Link>
      </div>

      {/* Tab Content */}
      <div
        role="tabpanel"
        id={`tabpanel-${activeTab}`}
        aria-labelledby={`tab-${activeTab}`}
        tabIndex={0}
        className="min-h-[400px] p-4 sm:p-5"
      >
        {/* Overview */}
        {activeTab === "overview" && (
          <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-4 gap-4">
            <div className={cn(INSPECTION_HUB_CARD, "p-4")}>
              <div className="text-xs font-medium text-neutral-600 dark:text-slate-400 uppercase tracking-wider mb-1">
                Moisture Readings
              </div>
              <div className="text-2xl font-bold text-brand-harbour-700 dark:text-brand-harbour-400">
                {moistureReadings.length}
              </div>
              {moistureReadings.length > 0 && (
                <div className="text-xs text-neutral-500 mt-1">
                  {readingsCheck === "failed" || queuedReadings.failed
                    ? "Not known. Reload the page to see how the job stands."
                    : queuedReadings.count
                      ? "Not known. Some readings are still on this device."
                      : !readingsSettled
                        ? "Checking the latest readings…"
                      : pointsSummary(judgedReadings)}
                </div>
              )}
            </div>
            <div className={cn(INSPECTION_HUB_CARD, "p-4")}>
              <div className="text-xs font-medium text-neutral-600 dark:text-slate-400 uppercase tracking-wider mb-1">
                Affected Areas
              </div>
              <div className="text-2xl font-bold text-amber-700 dark:text-amber-400">
                {inspection.affectedAreas.length}
              </div>
              {inspection.affectedAreas.length > 0 && (
                <div className="text-xs text-neutral-500 mt-1">
                  Total:{" "}
                  {inspection.affectedAreas
                    .reduce((s, a) => s + resolveAreaSqm(a), 0)
                    .toFixed(1)}{" "}
                  m²
                </div>
              )}
            </div>
            <div className={cn(INSPECTION_HUB_CARD, "p-4")}>
              <div className="text-xs font-medium text-neutral-600 dark:text-slate-400 uppercase tracking-wider mb-1">
                Scope Items
              </div>
              <div className="text-2xl font-bold text-indigo-600 dark:text-indigo-400">
                {scopeItems.filter((s) => s.isSelected).length}
              </div>
              <div className="text-xs text-neutral-500 mt-1">
                {scopeItems.filter((s) => s.autoDetermined).length}{" "}
                auto-determined
              </div>
            </div>
            <div className={cn(INSPECTION_HUB_CARD, "p-4")}>
              <div className="text-xs font-medium text-neutral-600 dark:text-slate-400 uppercase tracking-wider mb-1">
                Estimated Cost
              </div>
              <div className="text-2xl font-bold text-success">
                $
                {totalCost.toLocaleString("en-AU", {
                  minimumFractionDigits: 2,
                })}
              </div>
              <div className="text-xs text-neutral-500 mt-1">
                {inspection.costEstimates.length} line items
              </div>
            </div>

            <InspectionJourneyGuide
              inspectionId={inspection.id}
              status={inspection.status}
              clientId={inspection.clientId}
              reportId={inspection.reportId}
              sketchRoomCount={sketchRooms.length}
              photoCount={inspection.photos.length}
              moistureCount={moistureReadings.length}
              hasClassification={inspection.classifications.length > 0}
              showCompletenessInbox={isManagerOps}
            />

            {/* Classification Card */}
            {classification ? (
              <div className="md:col-span-2 p-4 rounded-xl border border-amber-200 dark:border-amber-800/50 bg-amber-50/50 dark:bg-amber-900/10">
                <div className="flex items-center justify-between mb-2">
                  <div className="text-xs font-medium text-amber-700 dark:text-amber-400 uppercase tracking-wider">
                    IICRC S500 Classification
                  </div>
                  <button
                    type="button"
                    onClick={() => setActiveTab("classification")}
                    className="text-xs text-brand-harbour-700 dark:text-brand-harbour-600 hover:underline"
                  >
                    Edit
                  </button>
                </div>
                <div className="flex items-center gap-4 mb-2">
                  <div>
                    <span className="text-sm text-neutral-600 dark:text-slate-400">
                      Category
                    </span>
                    <div className="text-xl font-bold text-neutral-900 dark:text-white">
                      {classification.category}
                    </div>
                  </div>
                  <div className="w-px h-10 bg-amber-200 dark:bg-amber-800" />
                  <div>
                    <span className="text-sm text-neutral-600 dark:text-slate-400">
                      Class
                    </span>
                    <div className="text-xl font-bold text-neutral-900 dark:text-white">
                      {classification.class}
                    </div>
                  </div>
                  {classification.confidence && (
                    <>
                      <div className="w-px h-10 bg-amber-200 dark:bg-amber-800" />
                      <div>
                        <span className="text-sm text-neutral-600 dark:text-slate-400">
                          Confidence
                        </span>
                        <div className="text-xl font-bold text-neutral-900 dark:text-white">
                          {classification.confidence}%
                        </div>
                      </div>
                    </>
                  )}
                </div>
                <p className="text-sm text-neutral-600 dark:text-slate-300">
                  {classification.justification}
                </p>
                <p className="text-xs text-neutral-600 dark:text-slate-500 mt-1">
                  Ref: {classification.standardReference}
                </p>
              </div>
            ) : (
              <div className="md:col-span-2 p-4 rounded-xl border border-dashed border-amber-300 dark:border-amber-800/50 bg-amber-50/30 dark:bg-amber-900/5">
                <p className="text-sm text-neutral-600 dark:text-slate-300 mb-2">
                  No IICRC classification yet — set Category and Class before
                  scoping.
                </p>
                <button
                  type="button"
                  onClick={() => setActiveTab("classification")}
                  className="text-sm font-medium text-brand-harbour-600 hover:underline"
                >
                  Classify now →
                </button>
              </div>
            )}

            {/* Environmental Summary */}
            <EnvironmentalSummary
              environmentalData={inspection.environmentalData}
            />

            {/* Make-safe is a hard submit blocker — keep it editable on the hub */}
            <div className="lg:col-span-4 md:col-span-2">
              <MakeSafeChecklist inspectionId={inspection.id} autoSave />
            </div>

            {/* RA-8798: the SWMS that "Attest stabilisation" on the Claims
                page needs signed. Made, read and signed here. */}
            <div className="lg:col-span-4 md:col-span-2">
              <SwmsPanel inspectionId={inspection.id} />
            </div>

            {/* Portal Invite */}
            <div className="lg:col-span-4 md:col-span-2">
              <PortalInvitePanel
                inspectionId={inspection.id}
                preselectedClientId={inspection.clientId ?? null}
                moneyWithheld={moneyWithheld}
              />
            </div>
          </div>
        )}

        {/* Environmental Tab */}
        {activeTab === "environmental" && (
          <div className="max-w-9xl space-y-4">
            {envData && !showEnvForm ? (
              <div className="p-6 rounded-xl border border-neutral-200 dark:border-slate-700/50 bg-white dark:bg-slate-900/50 space-y-6">
                <div className="flex items-center justify-between">
                  <h3 className="text-lg font-semibold flex items-center gap-2">
                    <Thermometer className="text-brand-harbour-500" size={20} />
                    Environmental Data
                  </h3>
                  <button
                    onClick={() => setShowEnvForm(true)}
                    className="text-sm text-brand-harbour-600 hover:underline"
                  >
                    Edit
                  </button>
                </div>
                <div className="grid grid-cols-2 gap-6">
                  <div>
                    <label className="text-xs text-neutral-600 dark:text-neutral-400 uppercase tracking-wider">
                      Ambient Temperature
                    </label>
                    <p className="text-2xl font-bold mt-1">
                      {envData.ambientTemperature}°C
                    </p>
                  </div>
                  <div>
                    <label className="text-xs text-neutral-600 dark:text-neutral-400 uppercase tracking-wider">
                      Humidity Level
                    </label>
                    <p className="text-2xl font-bold mt-1">
                      {envData.humidityLevel}%
                    </p>
                  </div>
                  <div>
                    <label className="text-xs text-neutral-600 dark:text-neutral-400 uppercase tracking-wider">
                      Dew Point
                    </label>
                    <p className="text-2xl font-bold mt-1">
                      {envData.dewPoint?.toFixed(1) ?? "Not calculated"}°C
                    </p>
                  </div>
                  <div>
                    <label className="text-xs text-neutral-600 dark:text-neutral-400 uppercase tracking-wider">
                      Air Circulation
                    </label>
                    <p className="text-2xl font-bold mt-1">
                      {envData.airCirculation ? "Active" : "None"}
                    </p>
                  </div>
                </div>
                {envData.weatherConditions && (
                  <div>
                    <label className="text-xs text-neutral-600 dark:text-neutral-400 uppercase tracking-wider">
                      Weather Conditions
                    </label>
                    <p className="mt-1 text-neutral-700 dark:text-slate-300">
                      {envData.weatherConditions}
                    </p>
                  </div>
                )}
                {envData.notes && (
                  <div>
                    <label className="text-xs text-neutral-600 dark:text-neutral-400 uppercase tracking-wider">
                      Notes
                    </label>
                    <p className="mt-1 text-neutral-700 dark:text-slate-300">
                      {envData.notes}
                    </p>
                  </div>
                )}
              </div>
            ) : (
              <div className="p-6 rounded-xl border border-neutral-200 dark:border-slate-700/50 bg-white dark:bg-slate-900/50 space-y-4">
                <h3 className="text-lg font-semibold flex items-center gap-2">
                  <Thermometer className="text-brand-harbour-500" size={20} />
                  {envData
                    ? "Edit Environmental Data"
                    : "Add Environmental Data"}
                </h3>
                <div className="grid grid-cols-2 gap-4">
                  <div>
                    <label className="text-xs text-neutral-600 dark:text-neutral-400 uppercase tracking-wider block mb-1">
                      Temperature (°C)
                    </label>
                    <input
                      type="number"
                      step="0.01"
                      value={envForm.ambientTemperature ?? ""}
                      onChange={(e) =>
                        setEnvForm((f) => ({
                          ...f,
                          ambientTemperature: parseReadingInput(e.target.value),
                        }))
                      }
                      className="w-full px-3 py-2 rounded-lg border border-neutral-200 dark:border-slate-700 bg-white dark:bg-slate-800 text-sm"
                    />
                  </div>
                  <div>
                    <label className="text-xs text-neutral-600 dark:text-neutral-400 uppercase tracking-wider block mb-1">
                      Humidity (%)
                    </label>
                    <input
                      type="number"
                      step="0.01"
                      value={envForm.humidityLevel ?? ""}
                      onChange={(e) =>
                        setEnvForm((f) => ({
                          ...f,
                          humidityLevel: parseReadingInput(e.target.value),
                        }))
                      }
                      className="w-full px-3 py-2 rounded-lg border border-neutral-200 dark:border-slate-700 bg-white dark:bg-slate-800 text-sm"
                    />
                  </div>
                </div>
                <div className="p-3 rounded-lg bg-brand-harbour-50 dark:bg-brand-harbour-900/20 text-sm text-brand-harbour-700 dark:text-brand-harbour-300">
                  Auto dew point:{" "}
                  <strong>
                    {envForm.ambientTemperature == null ||
                    envForm.humidityLevel == null
                      ? "—"
                      : `${calcDewPoint(
                          envForm.ambientTemperature,
                          envForm.humidityLevel,
                        )}°C`}
                  </strong>
                </div>
                <div className="flex items-center gap-3">
                  <input
                    type="checkbox"
                    id="airCirc"
                    checked={envForm.airCirculation}
                    onChange={(e) =>
                      setEnvForm((f) => ({
                        ...f,
                        airCirculation: e.target.checked,
                      }))
                    }
                    className="rounded"
                  />
                  <label htmlFor="airCirc" className="text-sm">
                    Air Circulation Active
                  </label>
                </div>
                <div>
                  <label className="text-xs text-neutral-600 dark:text-neutral-400 uppercase tracking-wider block mb-1">
                    Weather Conditions
                  </label>
                  <input
                    type="text"
                    value={envForm.weatherConditions}
                    onChange={(e) =>
                      setEnvForm((f) => ({
                        ...f,
                        weatherConditions: e.target.value,
                      }))
                    }
                    className="w-full px-3 py-2 rounded-lg border border-neutral-200 dark:border-slate-700 bg-white dark:bg-slate-800 text-sm"
                    placeholder="e.g. Sunny, 28°C"
                  />
                </div>
                <div>
                  <label className="text-xs text-neutral-600 dark:text-neutral-400 uppercase tracking-wider block mb-1">
                    Notes
                  </label>
                  <textarea
                    value={envForm.notes}
                    onChange={(e) =>
                      setEnvForm((f) => ({ ...f, notes: e.target.value }))
                    }
                    rows={3}
                    className="w-full px-3 py-2 rounded-lg border border-neutral-200 dark:border-slate-700 bg-white dark:bg-slate-800 text-sm resize-none"
                  />
                </div>
                <div className="flex gap-3">
                  <button
                    onClick={handleEnvSave}
                    disabled={savingEnv}
                    className="flex items-center gap-2 px-4 py-2 bg-brand-harbour-600 hover:bg-brand-harbour-700 disabled:opacity-50 text-white rounded-lg text-sm font-medium transition-colors"
                  >
                    {savingEnv ? (
                      <Loader2 size={14} className="animate-spin" />
                    ) : null}
                    {savingEnv ? "Saving..." : "Save"}
                  </button>
                  {envData && (
                    <button
                      onClick={() => setShowEnvForm(false)}
                      className="px-4 py-2 rounded-lg border border-neutral-200 dark:border-slate-700 text-sm"
                    >
                      Cancel
                    </button>
                  )}
                </div>
              </div>
            )}
            {!envData && !showEnvForm && (
              <button
                onClick={() => setShowEnvForm(true)}
                className="flex items-center gap-2 px-4 py-2 bg-brand-harbour-600 hover:bg-brand-harbour-700 text-white rounded-lg text-sm font-medium transition-colors"
              >
                <Plus size={16} /> Add Environmental Data
              </button>
            )}
            <MeterPhotoCapture
              inspectionId={inspection.id}
              mode="environmental"
              onReadingAccepted={() => {
                fetchInspection();
              }}
            />
          </div>
        )}

        {/* Moisture Readings Tab — Wave 3: water claims only */}
        {activeTab === "moisture" && showMoistureTabs && (
          <div className="space-y-4">
            <div className="flex items-center justify-between">
              <h3 className="font-semibold text-neutral-900 dark:text-white">
                Moisture Readings ({moistureReadings.length})
              </h3>
              <button
                onClick={() => setShowAddMoisture((v) => !v)}
                className="flex items-center gap-2 px-3 py-1.5 bg-brand-harbour-600 hover:bg-brand-harbour-700 text-white rounded-lg text-sm font-medium transition-colors"
              >
                <Plus size={14} /> Add Reading
              </button>
            </div>
            <MeterPhotoCapture
              inspectionId={inspection.id}
              mode="moisture"
              onReadingAccepted={() => {
                fetchInspection();
              }}
            />
            <GroupReadingsPanel
              inspectionId={inspection!.id}
              readings={moistureReadings.map((r) => ({
                id: r.id,
                location: r.location,
                moistureLevel: r.moistureLevel,
              }))}
              onApplied={() => fetchInspection()}
            />
            {showAddMoisture && (
              <div className="p-4 rounded-xl border border-brand-harbour-200 dark:border-brand-harbour-800/50 bg-brand-harbour-50/30 dark:bg-brand-harbour-900/10 space-y-3">
                <div className="grid grid-cols-2 sm:grid-cols-3 gap-3">
                  <div>
                    <label className="text-xs text-neutral-600 dark:text-neutral-400 uppercase tracking-wider block mb-1">
                      Location
                    </label>
                    {sketchRooms.length > 0 ? (
                      <>
                        <select
                          value={moistureForm.sketchRoomId ?? ""}
                          onChange={(e) => {
                            const next = e.target.value;
                            if (!next) {
                              setMoistureForm((f) => ({
                                ...f,
                                sketchRoomId: null,
                                location: "",
                              }));
                              return;
                            }
                            if (next === "__not_on_plan__") {
                              setMoistureForm((f) => ({
                                ...f,
                                sketchRoomId: "__not_on_plan__",
                                location: f.sketchRoomId === "__not_on_plan__"
                                  ? f.location
                                  : "",
                              }));
                              return;
                            }
                            const room = sketchRooms.find((r) => r.id === next);
                            setMoistureForm((f) => ({
                              ...f,
                              sketchRoomId: room?.id ?? null,
                              location: room?.name ?? "",
                            }));
                          }}
                          className="w-full px-3 py-2 rounded-lg border border-neutral-200 dark:border-slate-700 bg-white dark:bg-slate-800 text-sm"
                        >
                          <option value="">Select a room</option>
                          {sketchRooms.map((room) => (
                            <option key={room.id} value={room.id}>
                              {room.name}
                            </option>
                          ))}
                          <option value="__not_on_plan__">
                            Room not on the plan
                          </option>
                        </select>
                        {moistureForm.sketchRoomId === "__not_on_plan__" && (
                          <input
                            type="text"
                            value={moistureForm.location}
                            onChange={(e) =>
                              setMoistureForm((f) => ({
                                ...f,
                                location: e.target.value,
                              }))
                            }
                            className="mt-2 w-full px-3 py-2 rounded-lg border border-neutral-200 dark:border-slate-700 bg-white dark:bg-slate-800 text-sm"
                            placeholder="Describe the location"
                            aria-label="Room not on the plan"
                          />
                        )}
                      </>
                    ) : (
                      <input
                        type="text"
                        value={moistureForm.location}
                        onChange={(e) =>
                          setMoistureForm((f) => ({
                            ...f,
                            location: e.target.value,
                          }))
                        }
                        className="w-full px-3 py-2 rounded-lg border border-neutral-200 dark:border-slate-700 bg-white dark:bg-slate-800 text-sm"
                        placeholder="e.g. Living Room Wall"
                      />
                    )}
                  </div>
                  <div>
                    <label className="text-xs text-neutral-600 dark:text-neutral-400 uppercase tracking-wider block mb-1">
                      Surface Type
                    </label>
                    <input
                      type="text"
                      value={moistureForm.surfaceType}
                      onChange={(e) =>
                        setMoistureForm((f) => ({
                          ...f,
                          surfaceType: e.target.value,
                        }))
                      }
                      className="w-full px-3 py-2 rounded-lg border border-neutral-200 dark:border-slate-700 bg-white dark:bg-slate-800 text-sm"
                      placeholder="e.g. drywall"
                    />
                  </div>
                  <div>
                    <label className="text-xs text-neutral-600 dark:text-neutral-400 uppercase tracking-wider block mb-1">
                      Moisture Level (%)
                    </label>
                    <input
                      type="number"
                      step="0.01"
                      value={moistureForm.moistureLevel ?? ""}
                      onChange={(e) =>
                        setMoistureForm((f) => ({
                          ...f,
                          moistureLevel: parseReadingInput(e.target.value),
                        }))
                      }
                      className="w-full px-3 py-2 rounded-lg border border-neutral-200 dark:border-slate-700 bg-white dark:bg-slate-800 text-sm"
                    />
                  </div>
                  <div>
                    <label
                      htmlFor="moisture-unit"
                      className="text-xs text-neutral-600 dark:text-neutral-400 uppercase tracking-wider block mb-1"
                    >
                      Meter scale
                    </label>
                    <select
                      id="moisture-unit"
                      value={moistureForm.unit}
                      onChange={(e) =>
                        setMoistureForm((f) => ({
                          ...f,
                          unit: e.target.value as MeterUnit | "",
                        }))
                      }
                      className="w-full px-3 py-2 rounded-lg border border-neutral-200 dark:border-slate-700 bg-white dark:bg-slate-800 text-sm"
                    >
                      <option value="">Not recorded</option>
                      <option value="PERCENT_MC">% MC (moisture content)</option>
                      <option value="WME">WME (wood moisture equivalent)</option>
                    </select>
                  </div>
                  <div>
                    <label className="text-xs text-neutral-600 dark:text-neutral-400 uppercase tracking-wider block mb-1">
                      Depth
                    </label>
                    <select
                      value={moistureForm.depth}
                      onChange={(e) =>
                        setMoistureForm((f) => ({
                          ...f,
                          depth: e.target.value,
                        }))
                      }
                      className="w-full px-3 py-2 rounded-lg border border-neutral-200 dark:border-slate-700 bg-white dark:bg-slate-800 text-sm"
                    >
                      <option>Surface</option>
                      <option>Mid</option>
                      <option>Deep</option>
                    </select>
                  </div>
                  <div className="sm:col-span-2">
                    <label className="text-xs text-neutral-600 dark:text-neutral-400 uppercase tracking-wider block mb-1">
                      Notes
                    </label>
                    <input
                      type="text"
                      value={moistureForm.notes}
                      onChange={(e) =>
                        setMoistureForm((f) => ({
                          ...f,
                          notes: e.target.value,
                        }))
                      }
                      className="w-full px-3 py-2 rounded-lg border border-neutral-200 dark:border-slate-700 bg-white dark:bg-slate-800 text-sm"
                    />
                  </div>
                </div>
                {/* RA-8804: "Certify drying" needs one of each on the job. */}
                <div className="flex flex-col gap-2 text-sm text-neutral-700 dark:text-neutral-300">
                  <div className="flex items-start gap-2">
                    <Checkbox
                      id="moisture-is-baseline"
                      checked={moistureForm.isBaseline}
                      onCheckedChange={(value) =>
                        setMoistureForm((f) => ({
                          ...f,
                          isBaseline: value === true,
                          isMonitoringPoint:
                            value === true ? false : f.isMonitoringPoint,
                        }))
                      }
                    />
                    <label htmlFor="moisture-is-baseline">
                      Reference reading from an unaffected area (sets the drying
                      goal for this material)
                    </label>
                  </div>
                  <div className="flex items-start gap-2">
                    <Checkbox
                      id="moisture-is-monitoring"
                      checked={moistureForm.isMonitoringPoint}
                      onCheckedChange={(value) =>
                        setMoistureForm((f) => ({
                          ...f,
                          isMonitoringPoint: value === true,
                          isBaseline: value === true ? false : f.isBaseline,
                        }))
                      }
                    />
                    <label htmlFor="moisture-is-monitoring">
                      Monitoring point (measured again on each visit)
                    </label>
                  </div>
                </div>
                <div className="flex gap-2">
                  <button
                    onClick={handleAddMoisture}
                    disabled={addingMoisture || !moistureForm.location}
                    className="flex items-center gap-2 px-4 py-2 bg-brand-harbour-600 hover:bg-brand-harbour-700 disabled:opacity-50 text-white rounded-lg text-sm font-medium transition-colors"
                  >
                    {addingMoisture ? (
                      <Loader2 size={14} className="animate-spin" />
                    ) : null}
                    {addingMoisture ? "Adding..." : "Add Reading"}
                  </button>
                  <button
                    onClick={() => setShowAddMoisture(false)}
                    className="px-4 py-2 rounded-lg border border-neutral-200 dark:border-slate-700 text-sm"
                  >
                    Cancel
                  </button>
                </div>
              </div>
            )}
            {moistureReadings.length > 0 ? (
              <div className="overflow-x-auto rounded-xl border border-neutral-200 dark:border-slate-700/50">
                <table className="w-full">
                  <thead className="bg-neutral-50 dark:bg-slate-800/50">
                    <tr>
                      <th className="text-left px-4 py-3 text-xs font-semibold text-neutral-500 uppercase tracking-wider">
                        Location
                      </th>
                      <th className="text-left px-4 py-3 text-xs font-semibold text-neutral-500 uppercase tracking-wider">
                        Surface Type
                      </th>
                      <th className="text-left px-4 py-3 text-xs font-semibold text-neutral-500 uppercase tracking-wider">
                        Reading
                      </th>
                      <th className="text-left px-4 py-3 text-xs font-semibold text-neutral-500 uppercase tracking-wider">
                        Depth
                      </th>
                      <th className="text-left px-4 py-3 text-xs font-semibold text-neutral-500 uppercase tracking-wider">
                        Notes
                      </th>
                      <th className="px-4 py-3" />
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-neutral-100 dark:divide-slate-800">
                    {judgedReadings.readings.map((judged) => {
                      const reading = judged.row;
                      return (
                      <tr
                        key={reading.id}
                        className="hover:bg-neutral-50 dark:hover:bg-slate-800/30"
                      >
                        <td className="px-4 py-3 font-medium text-sm">
                          {reading.sketchRoom?.name ?? reading.location}
                        </td>
                        <td className="px-4 py-3 text-sm text-neutral-600 dark:text-slate-300 capitalize">
                          {reading.surfaceType}
                        </td>
                        <td className="px-4 py-3">
                          <span
                            className={cn(
                              "px-2 py-0.5 rounded-full text-sm font-semibold",
                              verdictTone(judged),
                            )}
                          >
                            {readingText(
                              reading.moistureLevel,
                              reading.unit,
                              reading.unitAssumed,
                            )}
                          </span>
                          <span className="mt-1 block text-xs text-neutral-600 dark:text-slate-400">
                            {verdictText(judged)}
                          </span>
                        </td>
                        <td className="px-4 py-3 text-sm text-neutral-600 dark:text-slate-300">
                          {reading.depth}
                        </td>
                        <td className="px-4 py-3 text-sm text-neutral-600 dark:text-neutral-400 max-w-[200px] truncate">
                          {reading.notes || "—"}
                        </td>
                        <td className="px-4 py-3">
                          {ownerActions && (
                            <button
                              onClick={() => handleDeleteMoisture(reading.id)}
                              aria-label={`Delete moisture reading for ${reading.location}`}
                              className="text-destructive hover:text-destructive transition-colors focus-visible:ring-2 focus-visible:ring-red-500 focus-visible:outline-none rounded"
                            >
                              <Trash2 size={14} aria-hidden="true" />
                            </button>
                          )}
                        </td>
                      </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
            ) : (
              <div className="text-center py-12 text-neutral-600 dark:text-neutral-400">
                No moisture readings recorded
              </div>
            )}
          </div>
        )}

        {/* Moisture Map Tab */}
        {activeTab === "moisture-map" && showMoistureTabs && (
          <div>
            {moistureReadings.length > 0 ? (
              <MoistureMappingCanvas
                readings={moistureReadings}
                initialPoints={moistureMapPoints}
                onPlaceReading={async (readingId, position) => {
                  setChangesPending((n) => n + 1);
                  try {
                    await saveReadingPlacement(
                      inspection.id,
                      readingId,
                      position,
                    );
                    readingEdits.current += 1;
                    setMoistureReadings((prev) =>
                      prev.map((r) =>
                        r.id === readingId ? { ...r, ...position } : r,
                      ),
                    );
                  } catch (error) {
                    // It may have been saved all the same.
                    void recheckReadings((rows) =>
                      rows.some(
                        (r) =>
                          r.id === readingId &&
                          r.mapX === position.mapX &&
                          r.mapY === position.mapY,
                      ),
                    );
                    throw error;
                  } finally {
                    setChangesPending((n) => n - 1);
                  }
                }}
                materialTargets={materialTargets}
                settled={readingsSettled}
              />
            ) : (
              <div className="text-center py-12 text-neutral-600 dark:text-neutral-400">
                No moisture readings to map — add readings first
              </div>
            )}
          </div>
        )}

        {/* Floor Plan / Sketch Tab — keep mounted (hidden) so tab switches
            don't dispose Fabric mid-debounce and wipe the saved drawing.
            SketchEditor owns viewport height; panels below scroll naturally. */}
        <div
          className={cn(
            "flex flex-col min-h-0 gap-4",
            activeTab !== "sketch" && "hidden",
          )}
          hidden={activeTab !== "sketch"}
        >
          <div className="grid gap-4 xl:grid-cols-[minmax(0,1fr)_280px] items-start">
            <SketchEditor
              key={inspection.id}
              embedMode="hub"
              inspectionId={inspection.id}
              propertyAddress={inspection.propertyAddress ?? undefined}
              propertyPostcode={inspection.propertyPostcode ?? undefined}
              propertyYearBuilt={inspection.propertyYearBuilt ?? undefined}
              autoFetchFloorPlan={autoFetchFloorPlan}
              onSketchPersisted={() => void refetchSketchRooms()}
              sketchReloadToken={sketchReloadToken}
              focusSketchRoomId={sketchFocusRoomId}
              mapMoistureForRoom={sketchMapMoisture}
              roomSeeds={affectedAreas.map((a) => ({
                name: a.roomZoneId,
                areaM2: a.affectedAreaSqm,
              }))}
              className="w-full"
            />
            <aside className="hidden xl:flex flex-col gap-3 sticky top-4">
              <FloorPlanFieldGuide />
              <SketchRoomCoveragePanel
                inspectionId={inspection.id}
                rooms={sketchRooms}
                moistureReadings={moistureReadings}
                scopeItems={scopeItems.map((s) => ({
                  isSelected: s.isSelected,
                  roomZoneId: (s as { roomZoneId?: string }).roomZoneId,
                  sketchRoomId: (s as { sketchRoomId?: string | null })
                    .sketchRoomId,
                }))}
              />
            </aside>
          </div>
          <details className="xl:hidden rounded-xl border border-neutral-200/80 dark:border-slate-700/60 bg-white dark:bg-slate-900/40 px-3 py-2">
            <summary className="cursor-pointer text-xs font-semibold text-neutral-600 dark:text-slate-300">
              Field checklist & room coverage
            </summary>
            <div className="mt-3 space-y-3 pb-1">
              <FloorPlanFieldGuide />
              <SketchRoomCoveragePanel
                inspectionId={inspection.id}
                rooms={sketchRooms}
                moistureReadings={moistureReadings}
                scopeItems={scopeItems.map((s) => ({
                  isSelected: s.isSelected,
                  roomZoneId: (s as { roomZoneId?: string }).roomZoneId,
                  sketchRoomId: (s as { sketchRoomId?: string | null })
                    .sketchRoomId,
                }))}
              />
            </div>
          </details>
          <div className="space-y-3 flex-shrink-0">
            <ClientPortalLinkButton
              inspectionId={inspection.id}
              moneyWithheld={moneyWithheld}
            />
            <ClientEvidenceReviewPanel inspectionId={inspection.id} />
            <SketchMeasurementChecklistLoader
              inspectionId={inspection.id}
              refreshToken={sketchReloadToken}
            />
            <HomeownerCapturePanel
              inspectionId={inspection.id}
              refreshToken={sketchReloadToken}
              onPromoted={() => {
                void refetchSketchRooms();
                setSketchReloadToken((token) => token + 1);
              }}
            />
          </div>
        </div>

        {/* Affected Areas Tab */}
        {activeTab === "areas" && (
          <div className="space-y-4">
            <div className="flex items-center justify-between">
              <h3 className="font-semibold text-neutral-900 dark:text-white">
                Affected Areas ({affectedAreas.length})
              </h3>
              <button
                onClick={() => setShowAddAreaForm((v) => !v)}
                className="flex items-center gap-2 px-3 py-1.5 bg-brand-harbour-600 hover:bg-brand-harbour-700 text-white rounded-lg text-sm font-medium transition-colors"
              >
                <Plus size={14} /> Add Area
              </button>
            </div>
            {showAddAreaForm && (
              <div className="p-4 rounded-xl border border-brand-harbour-200 dark:border-brand-harbour-800/50 bg-brand-harbour-50/30 dark:bg-brand-harbour-900/10 space-y-3">
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                  <div>
                    <label className="text-xs text-neutral-600 dark:text-neutral-400 uppercase tracking-wider block mb-1">
                      Room / Zone ID *
                    </label>
                    <input
                      type="text"
                      value={areaForm.roomZoneId}
                      onChange={(e) =>
                        setAreaForm((f) => ({
                          ...f,
                          roomZoneId: e.target.value,
                        }))
                      }
                      className="w-full px-3 py-2 rounded-lg border border-neutral-200 dark:border-slate-700 bg-white dark:bg-slate-800 text-sm"
                      placeholder="e.g. Living Room"
                    />
                  </div>
                  <div>
                    <label className="text-xs text-neutral-600 dark:text-neutral-400 uppercase tracking-wider block mb-1">
                      Affected Area (m²) *
                    </label>
                    <input
                      type="number"
                      value={areaForm.affectedAreaSqm}
                      onChange={(e) =>
                        setAreaForm((f) => ({
                          ...f,
                          affectedAreaSqm: e.target.value,
                        }))
                      }
                      className="w-full px-3 py-2 rounded-lg border border-neutral-200 dark:border-slate-700 bg-white dark:bg-slate-800 text-sm"
                      placeholder="e.g. 20"
                    />
                  </div>
                  <div>
                    <label className="text-xs text-neutral-600 dark:text-neutral-400 uppercase tracking-wider block mb-1">
                      Water Source *
                    </label>
                    <input
                      type="text"
                      value={areaForm.waterSource}
                      onChange={(e) =>
                        setAreaForm((f) => ({
                          ...f,
                          waterSource: e.target.value,
                        }))
                      }
                      className="w-full px-3 py-2 rounded-lg border border-neutral-200 dark:border-slate-700 bg-white dark:bg-slate-800 text-sm"
                      placeholder="e.g. burst pipe"
                    />
                  </div>
                  <div>
                    <label className="text-xs text-neutral-600 dark:text-neutral-400 uppercase tracking-wider block mb-1">
                      Time Since Loss (hours)
                    </label>
                    <input
                      type="number"
                      value={areaForm.timeSinceLoss}
                      onChange={(e) =>
                        setAreaForm((f) => ({
                          ...f,
                          timeSinceLoss: e.target.value,
                        }))
                      }
                      className="w-full px-3 py-2 rounded-lg border border-neutral-200 dark:border-slate-700 bg-white dark:bg-slate-800 text-sm"
                    />
                  </div>
                  <div className="sm:col-span-2">
                    <label className="text-xs text-neutral-600 dark:text-neutral-400 uppercase tracking-wider block mb-1">
                      Description
                    </label>
                    <input
                      type="text"
                      value={areaForm.description}
                      onChange={(e) =>
                        setAreaForm((f) => ({
                          ...f,
                          description: e.target.value,
                        }))
                      }
                      className="w-full px-3 py-2 rounded-lg border border-neutral-200 dark:border-slate-700 bg-white dark:bg-slate-800 text-sm"
                    />
                  </div>
                </div>
                <div className="flex gap-2">
                  <button
                    onClick={handleAddArea}
                    disabled={areaSubmitting}
                    className="flex items-center gap-2 px-4 py-2 bg-brand-harbour-600 hover:bg-brand-harbour-700 disabled:opacity-50 text-white rounded-lg text-sm font-medium transition-colors"
                  >
                    {areaSubmitting ? (
                      <Loader2 size={14} className="animate-spin" />
                    ) : null}
                    {areaSubmitting ? "Adding..." : "Add Area"}
                  </button>
                  <button
                    onClick={() => setShowAddAreaForm(false)}
                    className="px-4 py-2 rounded-lg border border-neutral-200 dark:border-slate-700 text-sm"
                  >
                    Cancel
                  </button>
                </div>
              </div>
            )}
            <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
              {affectedAreas.length > 0 ? (
                affectedAreas.map((area) => (
                  <div
                    key={area.id}
                    className="p-4 rounded-xl border border-neutral-200 dark:border-slate-700/50 bg-white dark:bg-slate-900/50"
                  >
                    {editingAreaId === area.id ? (
                      <div className="space-y-3">
                        <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                          <input
                            value={editAreaForm.roomZoneId}
                            onChange={(e) =>
                              setEditAreaForm((f) => ({
                                ...f,
                                roomZoneId: e.target.value,
                              }))
                            }
                            className="w-full px-3 py-2 rounded-lg border border-neutral-200 dark:border-slate-700 bg-white dark:bg-slate-800 text-sm"
                            placeholder="Room / zone"
                          />
                          <input
                            type="number"
                            value={editAreaForm.affectedAreaSqm}
                            onChange={(e) =>
                              setEditAreaForm((f) => ({
                                ...f,
                                affectedAreaSqm: e.target.value,
                              }))
                            }
                            className="w-full px-3 py-2 rounded-lg border border-neutral-200 dark:border-slate-700 bg-white dark:bg-slate-800 text-sm"
                            placeholder="Area m²"
                          />
                          <input
                            value={editAreaForm.waterSource}
                            onChange={(e) =>
                              setEditAreaForm((f) => ({
                                ...f,
                                waterSource: e.target.value,
                              }))
                            }
                            className="w-full px-3 py-2 rounded-lg border border-neutral-200 dark:border-slate-700 bg-white dark:bg-slate-800 text-sm"
                            placeholder="Water source"
                          />
                          <input
                            type="number"
                            value={editAreaForm.timeSinceLoss}
                            onChange={(e) =>
                              setEditAreaForm((f) => ({
                                ...f,
                                timeSinceLoss: e.target.value,
                              }))
                            }
                            className="w-full px-3 py-2 rounded-lg border border-neutral-200 dark:border-slate-700 bg-white dark:bg-slate-800 text-sm"
                            placeholder="Hours since loss"
                          />
                          <input
                            value={editAreaForm.description}
                            onChange={(e) =>
                              setEditAreaForm((f) => ({
                                ...f,
                                description: e.target.value,
                              }))
                            }
                            className="sm:col-span-2 w-full px-3 py-2 rounded-lg border border-neutral-200 dark:border-slate-700 bg-white dark:bg-slate-800 text-sm"
                            placeholder="Description"
                          />
                        </div>
                        <div className="flex gap-2">
                          <button
                            onClick={() => handleUpdateArea(area.id)}
                            disabled={areaSubmitting}
                            className="px-3 py-1.5 bg-brand-harbour-600 text-white rounded-lg text-sm"
                          >
                            Save
                          </button>
                          <button
                            onClick={() => setEditingAreaId(null)}
                            className="px-3 py-1.5 border rounded-lg text-sm"
                          >
                            Cancel
                          </button>
                        </div>
                      </div>
                    ) : (
                      <>
                        <div className="flex items-center justify-between mb-3">
                          <h4 className="font-semibold text-neutral-900 dark:text-white">
                            {area.roomZoneId}
                          </h4>
                          <div className="flex items-center gap-2">
                            {area.category && (
                              <span className="px-2 py-0.5 rounded text-xs font-medium bg-warning-subtle text-warning-subtle-foreground">
                                Cat {area.category}
                              </span>
                            )}
                            {area.class && (
                              <span className="px-2 py-0.5 rounded text-xs font-medium bg-purple-100 dark:bg-purple-900/30 text-purple-600">
                                Class {area.class}
                              </span>
                            )}
                            <button
                              onClick={() => {
                                setEditingAreaId(area.id);
                                setEditAreaForm({
                                  roomZoneId: area.roomZoneId,
                                  affectedAreaSqm: String(
                                    resolveAreaSqm(area) || "",
                                  ),
                                  waterSource: area.waterSource,
                                  timeSinceLoss:
                                    area.timeSinceLoss != null
                                      ? String(area.timeSinceLoss)
                                      : "",
                                  description: area.description ?? "",
                                });
                              }}
                              aria-label={`Edit area ${area.roomZoneId}`}
                              className="p-1 text-neutral-600 dark:text-neutral-400 hover:text-brand-harbour-600 transition-colors rounded"
                            >
                              <Pencil size={14} aria-hidden="true" />
                            </button>
                            <button
                              onClick={() => handleDeleteArea(area.id)}
                              aria-label={`Delete area ${area.roomZoneId}`}
                              className="p-1 text-destructive hover:text-destructive transition-colors focus-visible:ring-2 focus-visible:ring-red-500 focus-visible:outline-none rounded"
                            >
                              <Trash2 size={14} aria-hidden="true" />
                            </button>
                          </div>
                        </div>
                        <div className="grid grid-cols-2 gap-3 text-sm">
                          <div>
                            <span className="text-neutral-600 dark:text-neutral-400 text-xs">
                              Area
                            </span>
                            <p className="font-medium">
                              {resolveAreaSqm(area).toFixed(1)} m²
                            </p>
                          </div>
                          <div>
                            <span className="text-neutral-600 dark:text-neutral-400 text-xs">
                              Water Source
                            </span>
                            <p className="font-medium capitalize">
                              {area.waterSource}
                            </p>
                          </div>
                          {area.timeSinceLoss && (
                            <div>
                              <span className="text-neutral-600 dark:text-neutral-400 text-xs">
                                Time Since Loss
                              </span>
                              <p className="font-medium">
                                {area.timeSinceLoss}h
                              </p>
                            </div>
                          )}
                        </div>
                        {area.description && (
                          <p className="text-sm text-neutral-600 dark:text-slate-400 mt-3">
                            {area.description}
                          </p>
                        )}
                      </>
                    )}
                  </div>
                ))
              ) : (
                <div className="col-span-2 text-center py-12 space-y-3 text-neutral-600 dark:text-neutral-400">
                  <p>No affected areas recorded</p>
                  <button
                    type="button"
                    onClick={() => setShowAddAreaForm(true)}
                    className="text-sm font-medium text-brand-harbour-600 hover:underline"
                  >
                    Add the first affected room →
                  </button>
                </div>
              )}
            </div>
          </div>
        )}

        {/* Classification Tab */}
        {activeTab === "classification" && (
          <div className="space-y-4 max-w-9xl">
            <div className="p-5 rounded-xl border border-neutral-200 dark:border-slate-700/50 bg-white dark:bg-slate-900/50 space-y-4">
              <div>
                <h3 className="font-semibold text-neutral-900 dark:text-white">
                  Record IICRC Category &amp; Class
                </h3>
                <p className="text-sm text-neutral-500 mt-1">
                  Saves without a full inspection submit. Also updates water
                  damage gates used by Guided Capture.
                </p>
              </div>
              <div className="grid grid-cols-2 gap-3">
                <div>
                  <label className="text-xs text-neutral-500 uppercase tracking-wider">
                    Category
                  </label>
                  <select
                    value={classForm.category}
                    onChange={(e) =>
                      setClassForm((f) => ({ ...f, category: e.target.value }))
                    }
                    className="mt-1 w-full px-3 py-2 rounded-lg border border-neutral-200 dark:border-slate-700 bg-white dark:bg-slate-900 text-sm"
                  >
                    <option value="1">1 — Clean water</option>
                    <option value="2">2 — Contaminated</option>
                    <option value="3">3 — Grossly contaminated</option>
                  </select>
                </div>
                <div>
                  <label className="text-xs text-neutral-500 uppercase tracking-wider">
                    Class
                  </label>
                  <select
                    value={classForm.class}
                    onChange={(e) =>
                      setClassForm((f) => ({ ...f, class: e.target.value }))
                    }
                    className="mt-1 w-full px-3 py-2 rounded-lg border border-neutral-200 dark:border-slate-700 bg-white dark:bg-slate-900 text-sm"
                  >
                    <option value="1">1 — Least absorption</option>
                    <option value="2">2 — Significant absorption</option>
                    <option value="3">3 — Greatest absorption</option>
                    <option value="4">4 — Specialty drying</option>
                  </select>
                </div>
              </div>
              <div>
                <label className="text-xs text-neutral-500 uppercase tracking-wider">
                  Justification
                </label>
                <textarea
                  value={classForm.justification}
                  onChange={(e) =>
                    setClassForm((f) => ({
                      ...f,
                      justification: e.target.value,
                    }))
                  }
                  rows={3}
                  placeholder="Cite S500:2021 observations (source, materials, evaporation potential)…"
                  className="mt-1 w-full px-3 py-2 rounded-lg border border-neutral-200 dark:border-slate-700 bg-white dark:bg-slate-900 text-sm resize-none"
                />
              </div>
              <button
                type="button"
                onClick={handleSaveClassification}
                disabled={savingClass}
                className="inline-flex items-center gap-2 px-4 py-2 bg-brand-harbour-600 hover:bg-brand-harbour-700 disabled:opacity-50 text-white rounded-lg text-sm font-medium"
              >
                {savingClass ? (
                  <Loader2 size={14} className="animate-spin" />
                ) : (
                  <Save size={14} />
                )}
                Save classification
              </button>
            </div>

            {/* RA-1195: AI auto-classify — Apply now persists */}
            <AutoClassifyPanel
              inspectionId={inspection.id}
              onApply={async (s) => {
                const cat = s.waterCategory.replace("CATEGORY_", "");
                const cls = s.waterClass.replace("CLASS_", "");
                await persistClassification({
                  category: cat,
                  class: cls,
                  justification: s.reasoning,
                  confidence: s.confidence,
                });
                setClassForm({
                  category: cat,
                  class: cls,
                  justification: s.reasoning,
                });
              }}
            />
            {inspection.classifications.length > 0 ? (
              inspection.classifications.map((cls) => (
                <div
                  key={cls.id}
                  className="p-6 rounded-xl border border-amber-200 dark:border-amber-800/50 bg-amber-50/30 dark:bg-amber-900/10"
                >
                  <div className="flex items-center gap-6 mb-4">
                    <div className="text-center">
                      <div className="text-xs text-amber-700 dark:text-amber-400 uppercase font-semibold mb-1">
                        Category
                      </div>
                      <div className="w-16 h-16 rounded-full bg-warning-subtle flex items-center justify-center text-2xl font-bold text-warning-subtle-foreground">
                        {cls.category}
                      </div>
                    </div>
                    <div className="text-center">
                      <div className="text-xs text-purple-600 dark:text-purple-400 uppercase font-semibold mb-1">
                        Class
                      </div>
                      <div className="w-16 h-16 rounded-full bg-purple-100 dark:bg-purple-900/30 flex items-center justify-center text-2xl font-bold text-purple-700 dark:text-purple-300">
                        {cls.class}
                      </div>
                    </div>
                    {cls.confidence && (
                      <div className="text-center">
                        <div className="text-xs text-brand-harbour-700 dark:text-brand-harbour-400 uppercase font-semibold mb-1">
                          Confidence
                        </div>
                        <div className="w-16 h-16 rounded-full bg-brand-harbour-100 dark:bg-brand-harbour-900/30 flex items-center justify-center text-2xl font-bold text-brand-harbour-700 dark:text-brand-harbour-300">
                          {cls.confidence}%
                        </div>
                      </div>
                    )}
                  </div>
                  <div className="space-y-2">
                    <div>
                      <span className="text-xs text-neutral-600 dark:text-neutral-400 uppercase font-semibold">
                        Justification
                      </span>
                      <p className="text-sm text-neutral-700 dark:text-slate-300 mt-0.5">
                        {cls.justification}
                      </p>
                    </div>
                    <div>
                      <span className="text-xs text-neutral-600 dark:text-neutral-400 uppercase font-semibold">
                        Standard Reference
                      </span>
                      <p className="text-sm text-neutral-700 dark:text-slate-300 mt-0.5">
                        {cls.standardReference}
                      </p>
                    </div>
                  </div>
                </div>
              ))
            ) : (
              <div className="text-center py-8 text-neutral-600 dark:text-neutral-400 text-sm">
                No saved classification yet — use the form above or Auto-classify.
              </div>
            )}
          </div>
        )}

        {/* Scope Items Tab */}
        {activeTab === "scope" && (
          <div className="space-y-3">
            {scopeRoomHint && (
              <p className="text-sm rounded-lg border border-indigo-200 dark:border-indigo-800/50 bg-indigo-50/50 dark:bg-indigo-950/30 px-3 py-2 text-indigo-900 dark:text-indigo-100">
                Scope for room:{" "}
                <span className="font-semibold">{scopeRoomHint}</span> — match
                the line item zone to this name on the floor plan.
              </p>
            )}
            <div className="flex justify-end gap-2">
              <button
                onClick={() => setChecklistDialogOpen(true)}
                className="flex items-center gap-1.5 px-3 py-1.5 text-sm font-medium rounded-lg bg-indigo-50 dark:bg-indigo-900/20 text-indigo-600 dark:text-indigo-400 hover:bg-indigo-100 dark:hover:bg-indigo-900/40 transition-colors border border-indigo-200 dark:border-indigo-800/50"
              >
                <ListChecks size={15} />
                Apply IICRC Checklist
              </button>
              <button
                onClick={() => {
                  setShowAddScope(!showAddScope);
                  setAddScopeForm({
                    description: "",
                    itemType: "",
                    quantity: "",
                    unit: "",
                  });
                }}
                className="flex items-center gap-1.5 px-3 py-2 text-sm font-medium rounded-lg bg-brand-harbour-500 hover:bg-brand-harbour-600 text-white transition-colors"
              >
                <Plus size={15} />
                Add Scope Item
              </button>
              {/* RA-7003: the full scope editor (with the AI generator) had no
                  navigation entry anywhere in the app. */}
              <Link
                href={`/dashboard/inspections/${inspection.id}/scope-items`}
                className="flex items-center gap-1.5 px-3 py-2 text-sm font-medium rounded-lg border border-brand-harbour-500 text-brand-harbour-600 hover:bg-brand-harbour-50 dark:hover:bg-brand-harbour-900/20 transition-colors"
              >
                Open Scope Editor
              </Link>
            </div>

            {/* Apply Checklist Dialog */}
            <Dialog
              open={checklistDialogOpen}
              onOpenChange={setChecklistDialogOpen}
            >
              <DialogContent className="max-w-md">
                <DialogHeader>
                  <DialogTitle className="flex items-center gap-2">
                    <ListChecks size={18} className="text-indigo-500" />
                    Apply IICRC Checklist
                  </DialogTitle>
                </DialogHeader>
                <div className="space-y-4 py-2">
                  <div className="space-y-1.5">
                    <label className="text-xs font-semibold text-neutral-600 dark:text-slate-400 uppercase tracking-wider">
                      Select Template
                    </label>
                    <Select
                      value={selectedChecklistId}
                      onValueChange={setSelectedChecklistId}
                    >
                      <SelectTrigger>
                        <SelectValue placeholder="Choose a checklist template…" />
                      </SelectTrigger>
                      <SelectContent>
                        {IICRC_CHECKLISTS.map((tpl) => (
                          <SelectItem key={tpl.id} value={tpl.id}>
                            {tpl.name}
                          </SelectItem>
                        ))}
                      </SelectContent>
                    </Select>
                  </div>
                </div>
                <DialogFooter>
                  <Button
                    variant="outline"
                    onClick={() => setChecklistDialogOpen(false)}
                  >
                    Cancel
                  </Button>
                  <Button
                    onClick={applyChecklist}
                    disabled={applyingChecklist || !selectedChecklistId}
                  >
                    {applyingChecklist ? (
                      <Loader2 size={14} className="animate-spin mr-1" />
                    ) : null}
                    Apply Checklist
                  </Button>
                </DialogFooter>
              </DialogContent>
            </Dialog>

            {showAddScope && (
              <div className="p-4 rounded-xl border border-brand-harbour-200 dark:border-brand-harbour-800/50 bg-brand-harbour-50/30 dark:bg-brand-harbour-900/10 space-y-3">
                <h4 className="text-sm font-semibold text-brand-harbour-700 dark:text-brand-harbour-300">
                  New Scope Item
                </h4>
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                  <div className="sm:col-span-2">
                    <label className="text-xs text-neutral-500 uppercase tracking-wider">
                      Description *
                    </label>
                    <input
                      type="text"
                      value={addScopeForm.description}
                      onChange={(e) =>
                        setAddScopeForm((f) => ({
                          ...f,
                          description: e.target.value,
                        }))
                      }
                      placeholder="e.g. Remove wet carpet and pad"
                      className="mt-1 w-full px-3 py-2 text-sm rounded-lg border border-neutral-200 dark:border-slate-700 bg-white dark:bg-slate-900 focus:outline-none focus:ring-2 focus:ring-brand-harbour-500"
                    />
                  </div>
                  <div>
                    <label className="text-xs text-neutral-500 uppercase tracking-wider">
                      Item Type *
                    </label>
                    <input
                      type="text"
                      value={addScopeForm.itemType}
                      onChange={(e) =>
                        setAddScopeForm((f) => ({
                          ...f,
                          itemType: e.target.value,
                        }))
                      }
                      placeholder="e.g. remove_carpet"
                      className="mt-1 w-full px-3 py-2 text-sm rounded-lg border border-neutral-200 dark:border-slate-700 bg-white dark:bg-slate-900 focus:outline-none focus:ring-2 focus:ring-brand-harbour-500"
                    />
                  </div>
                  <div>
                    <label className="text-xs text-neutral-500 uppercase tracking-wider">
                      Quantity
                    </label>
                    <input
                      type="number"
                      value={addScopeForm.quantity}
                      onChange={(e) =>
                        setAddScopeForm((f) => ({
                          ...f,
                          quantity: e.target.value,
                        }))
                      }
                      placeholder="e.g. 25"
                      className="mt-1 w-full px-3 py-2 text-sm rounded-lg border border-neutral-200 dark:border-slate-700 bg-white dark:bg-slate-900 focus:outline-none focus:ring-2 focus:ring-brand-harbour-500"
                    />
                  </div>
                  <div>
                    <label className="text-xs text-neutral-500 uppercase tracking-wider">
                      Unit
                    </label>
                    <input
                      type="text"
                      value={addScopeForm.unit}
                      onChange={(e) =>
                        setAddScopeForm((f) => ({ ...f, unit: e.target.value }))
                      }
                      placeholder="e.g. m²"
                      className="mt-1 w-full px-3 py-2 text-sm rounded-lg border border-neutral-200 dark:border-slate-700 bg-white dark:bg-slate-900 focus:outline-none focus:ring-2 focus:ring-brand-harbour-500"
                    />
                  </div>
                </div>
                <div className="flex gap-2 justify-end">
                  <button
                    onClick={() => setShowAddScope(false)}
                    className="flex items-center gap-1.5 px-3 py-1.5 text-sm rounded-lg border border-neutral-200 dark:border-slate-700 hover:bg-neutral-50 dark:hover:bg-slate-800 transition-colors"
                  >
                    <X size={14} /> Cancel
                  </button>
                  <button
                    onClick={async () => {
                      if (!addScopeForm.description || !addScopeForm.itemType) {
                        toast.error("Description and Item Type are required");
                        return;
                      }
                      try {
                        const res = await fetch(
                          `/api/inspections/${id}/scope-items`,
                          {
                            method: "POST",
                            headers: { "Content-Type": "application/json" },
                            body: JSON.stringify({
                              description: addScopeForm.description,
                              itemType: addScopeForm.itemType,
                              quantity: addScopeForm.quantity
                                ? parseFloat(addScopeForm.quantity)
                                : null,
                              unit: addScopeForm.unit || null,
                            }),
                          },
                        );
                        if (!res.ok)
                          throw new Error("Failed to add scope item");
                        const data = await res.json();
                        setScopeItems((prev) => [...prev, data.scopeItem]);
                        setShowAddScope(false);
                        setAddScopeForm({
                          description: "",
                          itemType: "",
                          quantity: "",
                          unit: "",
                        });
                        toast.success("Scope item added");
                      } catch {
                        toast.error("Failed to add scope item");
                      }
                    }}
                    className="flex items-center gap-1.5 px-3 py-1.5 text-sm font-medium rounded-lg bg-brand-harbour-500 hover:bg-brand-harbour-600 text-white transition-colors"
                  >
                    <Save size={14} /> Add Item
                  </button>
                </div>
              </div>
            )}
            {scopeItems.length > 0 ? (
              scopeItems.map((item) => (
                <div
                  key={item.id}
                  className={cn(
                    "p-4 rounded-xl border bg-white dark:bg-slate-900/50",
                    item.isSelected
                      ? "border-emerald-200 dark:border-emerald-800/50"
                      : "border-neutral-200 dark:border-slate-700/50 opacity-60",
                  )}
                >
                  {editingScopeItem === item.id ? (
                    <div className="space-y-3">
                      <div>
                        <label className="text-xs text-neutral-500 uppercase tracking-wider">
                          Description
                        </label>
                        <input
                          type="text"
                          value={editScopeForm.description}
                          onChange={(e) =>
                            setEditScopeForm((f) => ({
                              ...f,
                              description: e.target.value,
                            }))
                          }
                          className="mt-1 w-full px-3 py-2 text-sm rounded-lg border border-neutral-200 dark:border-slate-700 bg-white dark:bg-slate-900 focus:outline-none focus:ring-2 focus:ring-brand-harbour-500"
                        />
                      </div>
                      <div className="grid grid-cols-2 gap-3">
                        <div>
                          <label className="text-xs text-neutral-500 uppercase tracking-wider">
                            Quantity
                          </label>
                          <input
                            type="number"
                            value={editScopeForm.quantity}
                            onChange={(e) =>
                              setEditScopeForm((f) => ({
                                ...f,
                                quantity: e.target.value,
                              }))
                            }
                            className="mt-1 w-full px-3 py-2 text-sm rounded-lg border border-neutral-200 dark:border-slate-700 bg-white dark:bg-slate-900 focus:outline-none focus:ring-2 focus:ring-brand-harbour-500"
                          />
                        </div>
                        <div>
                          <label className="text-xs text-neutral-500 uppercase tracking-wider">
                            Unit
                          </label>
                          <input
                            type="text"
                            value={editScopeForm.unit}
                            onChange={(e) =>
                              setEditScopeForm((f) => ({
                                ...f,
                                unit: e.target.value,
                              }))
                            }
                            className="mt-1 w-full px-3 py-2 text-sm rounded-lg border border-neutral-200 dark:border-slate-700 bg-white dark:bg-slate-900 focus:outline-none focus:ring-2 focus:ring-brand-harbour-500"
                          />
                        </div>
                      </div>
                      <div className="flex gap-2 justify-end">
                        <button
                          onClick={() => setEditingScopeItem(null)}
                          className="flex items-center gap-1.5 px-3 py-1.5 text-sm rounded-lg border border-neutral-200 dark:border-slate-700 hover:bg-neutral-50 dark:hover:bg-slate-800 transition-colors"
                        >
                          <X size={14} /> Cancel
                        </button>
                        <button
                          onClick={async () => {
                            try {
                              const res = await fetch(
                                `/api/inspections/${id}/scope-items/${item.id}`,
                                {
                                  method: "PATCH",
                                  headers: {
                                    "Content-Type": "application/json",
                                  },
                                  body: JSON.stringify({
                                    description: editScopeForm.description,
                                    quantity: editScopeForm.quantity
                                      ? parseFloat(editScopeForm.quantity)
                                      : null,
                                    unit: editScopeForm.unit || null,
                                  }),
                                },
                              );
                              if (!res.ok)
                                throw new Error("Failed to update scope item");
                              const data = await res.json();
                              setScopeItems((prev) =>
                                prev.map((s) =>
                                  s.id === item.id
                                    ? { ...s, ...data.scopeItem }
                                    : s,
                                ),
                              );
                              setEditingScopeItem(null);
                              toast.success("Scope item updated");
                            } catch {
                              toast.error("Failed to update scope item");
                            }
                          }}
                          className="flex items-center gap-1.5 px-3 py-1.5 text-sm font-medium rounded-lg bg-brand-harbour-500 hover:bg-brand-harbour-600 text-white transition-colors"
                        >
                          <Save size={14} /> Save
                        </button>
                      </div>
                    </div>
                  ) : (
                    <div className="flex items-start gap-3">
                      <button
                        onClick={async () => {
                          const newSelected = !item.isSelected;
                          setScopeItems((prev) =>
                            prev.map((s) =>
                              s.id === item.id
                                ? { ...s, isSelected: newSelected }
                                : s,
                            ),
                          );
                          try {
                            const res = await fetch(
                              `/api/inspections/${id}/scope-items/${item.id}`,
                              {
                                method: "PATCH",
                                headers: { "Content-Type": "application/json" },
                                body: JSON.stringify({
                                  isSelected: newSelected,
                                }),
                              },
                            );
                            if (!res.ok) {
                              setScopeItems((prev) =>
                                prev.map((s) =>
                                  s.id === item.id
                                    ? { ...s, isSelected: !newSelected }
                                    : s,
                                ),
                              );
                              toast.error("Failed to update scope item");
                            }
                          } catch {
                            setScopeItems((prev) =>
                              prev.map((s) =>
                                s.id === item.id
                                  ? { ...s, isSelected: !newSelected }
                                  : s,
                              ),
                            );
                            toast.error("Failed to update scope item");
                          }
                        }}
                        role="checkbox"
                        aria-checked={item.isSelected}
                        aria-label={
                          item.isSelected
                            ? `Deselect: ${item.description}`
                            : `Select: ${item.description}`
                        }
                        className={cn(
                          "w-5 h-5 rounded flex items-center justify-center flex-shrink-0 mt-0.5 transition-colors focus-visible:ring-2 focus-visible:ring-emerald-500 focus-visible:outline-none",
                          item.isSelected
                            ? "bg-emerald-500 text-white hover:bg-emerald-600"
                            : "bg-neutral-200 dark:bg-slate-700 hover:bg-neutral-300 dark:hover:bg-slate-600",
                        )}
                      >
                        {item.isSelected && (
                          <CheckCircle2 size={14} aria-hidden="true" />
                        )}
                      </button>
                      <div className="flex-1 min-w-0">
                        <div className="flex items-center gap-2 flex-wrap">
                          <span className="font-medium text-sm">
                            {item.description}
                          </span>
                          {item.autoDetermined && (
                            <span className="px-1.5 py-0.5 rounded text-xs bg-brand-harbour-100 dark:bg-brand-harbour-900/30 text-brand-harbour-700 dark:text-brand-harbour-400">
                              Auto
                            </span>
                          )}
                          {item.isRequired && (
                            <span className="px-1.5 py-0.5 rounded text-xs bg-destructive-subtle text-destructive-subtle-foreground">
                              Required
                            </span>
                          )}
                        </div>
                        {item.justification && (
                          <p className="text-xs text-neutral-600 dark:text-slate-500 mt-1">
                            {item.justification}
                          </p>
                        )}
                        {item.quantity && (
                          <p className="text-xs text-neutral-500 mt-1">
                            Qty: {item.quantity} {item.unit}
                          </p>
                        )}
                      </div>
                      <div className="flex items-center gap-1 flex-shrink-0">
                        <button
                          onClick={() => {
                            setEditingScopeItem(item.id);
                            setEditScopeForm({
                              description: item.description,
                              quantity:
                                item.quantity != null
                                  ? String(item.quantity)
                                  : "",
                              unit: item.unit ?? "",
                            });
                          }}
                          aria-label={`Edit scope item: ${item.description}`}
                          className="p-1.5 rounded-lg text-neutral-600 dark:text-neutral-400 hover:text-brand-harbour-600 hover:bg-brand-harbour-50 dark:hover:bg-brand-harbour-900/20 transition-colors focus-visible:ring-2 focus-visible:ring-brand-harbour-500 focus-visible:outline-none"
                        >
                          <Pencil size={14} aria-hidden="true" />
                        </button>
                        <button
                          onClick={async () => {
                            const ok = await confirm.ask({
                              title: "Delete scope item?",
                              confirmLabel: "Delete",
                              destructive: true,
                            });
                            if (!ok) return;
                            try {
                              const res = await fetch(
                                `/api/inspections/${id}/scope-items/${item.id}`,
                                { method: "DELETE" },
                              );
                              if (!res.ok)
                                throw new Error("Failed to delete scope item");
                              setScopeItems((prev) =>
                                prev.filter((s) => s.id !== item.id),
                              );
                              toast.success("Scope item deleted");
                            } catch {
                              toast.error("Failed to delete scope item");
                            }
                          }}
                          aria-label={`Delete scope item: ${item.description}`}
                          className="p-1.5 rounded-lg text-neutral-600 dark:text-neutral-400 hover:text-destructive-subtle-foreground hover:bg-destructive-subtle dark:hover:bg-red-900/20 transition-colors focus-visible:ring-2 focus-visible:ring-red-500 focus-visible:outline-none"
                        >
                          <Trash2 size={14} aria-hidden="true" />
                        </button>
                      </div>
                    </div>
                  )}
                </div>
              ))
            ) : (
              <div className="text-center py-12 text-neutral-600 dark:text-neutral-400">
                No scope items — submit the inspection to auto-determine scope,
                or add one above
              </div>
            )}
          </div>
        )}

        {/* Cost Estimates Tab */}
        {activeTab === "costs" && (
          <div className="space-y-4">
            <div className="flex flex-wrap items-center justify-between gap-3">
              <div>
                <h3 className="font-semibold text-neutral-900 dark:text-white">
                  Cost estimates
                </h3>
                <p className="text-sm text-neutral-500">
                  Generated from selected scope items using your company rates
                  (or typical industry midpoints).
                </p>
              </div>
              <button
                type="button"
                onClick={handleGenerateCosts}
                disabled={
                  generatingCosts ||
                  scopeItems.filter((s) => s.isSelected).length === 0
                }
                className="inline-flex items-center gap-2 px-4 py-2 bg-brand-harbour-600 hover:bg-brand-harbour-700 disabled:opacity-50 text-white rounded-lg text-sm font-medium"
              >
                {generatingCosts ? (
                  <Loader2 size={14} className="animate-spin" />
                ) : (
                  <DollarSign size={14} />
                )}
                {inspection.costEstimates.length > 0
                  ? "Regenerate from scope"
                  : "Generate from scope"}
              </button>
            </div>
            {blockedCosts && (
              <div className="mb-4">
                <BlockedPricingNotice
                  blocked={blockedCosts}
                  title="Cost estimate"
                />
              </div>
            )}
            {inspection.costEstimates.length > 0 ? (
              <div className="overflow-x-auto rounded-xl border border-neutral-200 dark:border-slate-700/50">
                <table className="w-full">
                  <thead className="bg-neutral-50 dark:bg-slate-800/50">
                    <tr>
                      <th className="text-left px-4 py-3 text-xs font-semibold text-neutral-500 uppercase tracking-wider">
                        Category
                      </th>
                      <th className="text-left px-4 py-3 text-xs font-semibold text-neutral-500 uppercase tracking-wider">
                        Description
                      </th>
                      <th className="text-right px-4 py-3 text-xs font-semibold text-neutral-500 uppercase tracking-wider">
                        Qty
                      </th>
                      <th className="text-right px-4 py-3 text-xs font-semibold text-neutral-500 uppercase tracking-wider">
                        Rate
                      </th>
                      <th className="text-right px-4 py-3 text-xs font-semibold text-neutral-500 uppercase tracking-wider">
                        Total
                      </th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-neutral-100 dark:divide-slate-800">
                    {inspection.costEstimates.map((cost) => (
                      <tr
                        key={cost.id}
                        className="hover:bg-neutral-50 dark:hover:bg-slate-800/30"
                      >
                        <td className="px-4 py-3 text-sm">
                          <span className="px-2 py-0.5 rounded text-xs font-medium bg-neutral-100 dark:bg-slate-800 text-neutral-600 dark:text-slate-300">
                            {cost.category}
                          </span>
                        </td>
                        <td className="px-4 py-3 text-sm font-medium">
                          {cost.description}
                        </td>
                        <td className="px-4 py-3 text-sm text-right">
                          {cost.quantity} {cost.unit}
                        </td>
                        <td className="px-4 py-3 text-sm text-right">
                          ${cost.rate.toFixed(2)}
                        </td>
                        <td className="px-4 py-3 text-sm text-right font-semibold">
                          ${cost.total.toFixed(2)}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                  <tfoot className="bg-neutral-50 dark:bg-slate-800/50">
                    <tr>
                      <td
                        colSpan={4}
                        className="px-4 py-3 text-sm font-semibold text-right"
                      >
                        Total
                      </td>
                      <td className="px-4 py-3 text-sm font-bold text-right text-success">
                        $
                        {totalCost.toLocaleString("en-AU", {
                          minimumFractionDigits: 2,
                        })}
                      </td>
                    </tr>
                  </tfoot>
                </table>
              </div>
            ) : (
              <div className="text-center py-12 space-y-3 text-neutral-600 dark:text-neutral-400">
                <p>
                  No cost estimates yet. Select scope items, then generate from
                  the pricing engine.
                </p>
                {scopeItems.filter((s) => s.isSelected).length === 0 ? (
                  <button
                    type="button"
                    onClick={() => setActiveTab("scope")}
                    className="text-sm font-medium text-brand-harbour-600 hover:underline"
                  >
                    Add / select scope items →
                  </button>
                ) : (
                  <p className="text-sm">
                    {scopeItems.filter((s) => s.isSelected).length} selected
                    scope item
                    {scopeItems.filter((s) => s.isSelected).length === 1
                      ? ""
                      : "s"}{" "}
                    ready — use Generate above.
                  </p>
                )}
              </div>
            )}
          </div>
        )}

        {/* Activity Tab */}
        {activeTab === "activity" && (
          <ActivityTimeline inspectionId={inspection.id} />
        )}

        {/* Insurer Profile Tab */}
        {activeTab === "insurer" && (
          <InsurerProfilePanel inspectionId={inspection.id} />
        )}

        {/* Live Teacher Tab (RA-7031 / RA-1132i) — flag-gated */}
        {activeTab === "live-teacher" && isLiveTeacherEnabled() && (
          <VoiceAssistant inspectionId={inspection.id} />
        )}

        {/* Inspection Sidekick (P0 #2) — persistent bottom-sheet entry point,
            same rollout flag as Live Teacher. Text-first, read-only tools. */}
        {isLiveTeacherEnabled() && (
          <div className="fixed bottom-4 right-4 z-40">
            <InspectionSidekick inspectionId={inspection.id} />
          </div>
        )}

        {/* Photos Tab */}
        {activeTab === "photos" && (
          <div>
            <div className="flex items-center justify-between mb-4">
              <h3 className="font-semibold text-neutral-900 dark:text-white">
                Photos ({inspection.photos.length})
              </h3>
              <div className="flex items-center gap-2">
                {/* RA-448: Link to full evidence screen with label display/editing */}
                <Link
                  href={`/dashboard/inspections/${inspection.id}/photos`}
                  className="flex items-center gap-1.5 px-3 py-2 border border-neutral-200 dark:border-neutral-700 bg-neutral-100 dark:bg-neutral-800 hover:bg-neutral-200 dark:hover:bg-neutral-700 text-neutral-700 dark:text-neutral-300 rounded-lg text-sm font-medium transition-colors"
                >
                  <Camera size={14} />
                  Evidence Screen
                </Link>
                <InspectionPhotoUploadControl
                  inspectionId={inspection.id}
                  multiple
                  onVerified={(photo) => setInspection((prev) => prev ? {
                    ...prev,
                    photos: [...prev.photos, photo as unknown as Inspection["photos"][number]],
                  } : prev)}
                />
              </div>
              {/* end button group — RA-448 */}
            </div>
            {inspection.photos.length > 0 ? (
              <div className="grid grid-cols-2 sm:grid-cols-3 md:grid-cols-4 lg:grid-cols-5 gap-3">
                {inspection.photos.map((photo) => (
                  <div
                    key={photo.id}
                    className="group relative aspect-square rounded-xl overflow-hidden border border-neutral-200 dark:border-slate-700/50 hover:border-brand-harbour-400 transition-all bg-neutral-100 dark:bg-slate-800"
                  >
                    <a
                      href={photo.url}
                      target="_blank"
                      rel="noopener noreferrer"
                      className="block w-full h-full"
                    >
                      <img
                        src={photo.thumbnailUrl || photo.url}
                        alt={photo.location || "Inspection photo"}
                        className="w-full h-full object-cover group-hover:scale-105 transition-transform duration-300"
                      />
                    </a>
                    <div className="absolute top-1 right-1 flex gap-1 opacity-0 group-hover:opacity-100 transition-opacity">
                      <button
                        type="button"
                        onClick={() => {
                          setEditingPhotoId(photo.id);
                          setPhotoCaptionDraft(
                            photo.location || photo.description || "",
                          );
                        }}
                        className="p-1.5 rounded-md bg-black/60 text-white hover:bg-black/80"
                        aria-label="Edit caption"
                      >
                        <Pencil size={12} />
                      </button>
                      <button
                        type="button"
                        onClick={() => handleDeletePhoto(photo.id)}
                        className="p-1.5 rounded-md bg-black/60 text-white hover:bg-red-600"
                        aria-label="Delete photo"
                      >
                        <Trash2 size={12} />
                      </button>
                    </div>
                    {editingPhotoId === photo.id ? (
                      <div className="absolute inset-x-0 bottom-0 bg-black/80 p-2 space-y-1">
                        <input
                          value={photoCaptionDraft}
                          onChange={(e) => setPhotoCaptionDraft(e.target.value)}
                          className="w-full px-2 py-1 rounded text-xs bg-white text-neutral-900"
                          placeholder="Caption / location"
                        />
                        <div className="flex gap-1">
                          <button
                            type="button"
                            onClick={() => handleSavePhotoCaption(photo.id)}
                            className="flex-1 text-[11px] py-1 rounded bg-brand-harbour-600 text-white"
                          >
                            Save
                          </button>
                          <button
                            type="button"
                            onClick={() => setEditingPhotoId(null)}
                            className="flex-1 text-[11px] py-1 rounded bg-neutral-600 text-white"
                          >
                            Cancel
                          </button>
                        </div>
                      </div>
                    ) : (
                      (photo.location || photo.description) && (
                        <div className="absolute bottom-0 left-0 right-0 bg-gradient-to-t from-black/70 to-transparent p-2">
                          <p className="text-xs text-white truncate">
                            {photo.location || photo.description}
                          </p>
                        </div>
                      )
                    )}
                  </div>
                ))}
              </div>
            ) : (
              <div className="text-center py-12 space-y-3 text-neutral-600 dark:text-neutral-400">
                <p>No photos uploaded</p>
                <div className="flex flex-wrap justify-center gap-3">
                  <span className="text-sm">Use Upload Photo above to choose a file.</span>
                  <Link
                    href={`/dashboard/inspections/${inspection.id}/capture`}
                    className="text-sm font-medium text-brand-harbour-600 hover:underline"
                  >
                    Open Guided Capture →
                  </Link>
                </div>
              </div>
            )}
          </div>
        )}
      </div>
      </section>

      {/* Pilot ease-of-use survey — shown once per technician after COMPLETED */}
      <NirPilotSurvey
        inspectionId={inspection.id}
        inspectionStatus={inspection.status}
      />

      {inspection.status !== "COMPLETED" && (
        <CapturePhotoFab
          inspectionId={inspection.id}
          inspectionStatus={inspection.status}
          onUploaded={(photo) => setInspection((prev) => prev ? {
            ...prev,
            photos: prev.photos.some((row) => row.id === photo.id)
              ? prev.photos
              : [...prev.photos, photo as unknown as Inspection["photos"][number]],
          } : prev)}
        />
      )}

      {/* Mobile bottom nav — field shortcuts on small screens */}
      <MobileNav inspectionId={inspection.id} />

      {/* T13: engagement-time licence verification (rule 28) for USER-role
          technicians before generating an IICRC-cited NIR report. */}
      <EngagementLicenceModal
        open={licenceModalOpen}
        onOpenChange={setLicenceModalOpen}
        inspectionId={inspection.id}
        onConfirmed={() => {
          setLicenceModalOpen(false);
          void performGenerateReport();
        }}
      />
    </div>
  );
}
