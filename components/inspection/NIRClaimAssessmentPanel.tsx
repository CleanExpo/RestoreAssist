"use client";

/**
 * NIRClaimAssessmentPanel — RA-291
 *
 * Renders the appropriate claim-type-specific assessment form based on the
 * inspection's current NIRClaimType. Supports all 10 NIR claim types:
 *   WATER | FIRE | MOULD | STORM | CONTENTS | BIOHAZARD | ODOUR | CARPET | HVAC | ASBESTOS
 *
 * Also provides an always-available Australian Compliance section.
 *
 * Data flow:
 *   1. On mount / claimType change → GET /api/inspections/[id]/[route]
 *   2. Save → POST /api/inspections/[id]/[route]
 *   3. Australian Compliance → GET/POST /api/inspections/[id]/australian-compliance
 */

import {
  forwardRef,
  useState,
  useEffect,
  useCallback,
  useImperativeHandle,
  useRef,
} from "react";
import toast from "react-hot-toast";
import ThirdPartyReportReader from "@/components/third-party-report/ThirdPartyReportReader";
import {
  LAB_FIELDS,
  LAB_FIELD_LABELS,
  NUMERIC_LAB_FIELDS,
  type LabField,
} from "@/lib/third-party-report/schema";
import {
  beginCapture,
  CaptureAccountChangedError,
  sendAs,
  isSameSignIn,
  type CaptureOwner,
} from "@/lib/offline/account-boundary";
import { apiErrorMessage } from "@/lib/api-error-message";
import { readIfCurrent } from "@/lib/nir-draft-save";
import {
  DISPOSITION_OPTIONS,
  dispositionLabel,
} from "@/lib/contents/disposition";
import {
  CONDITION_GRADES,
  CONDITION_GRADE_LABELS,
  type ConditionGrade,
  type PackOutItemInput,
} from "@/lib/contents/pack-out-item-schema";
import {
  Droplets,
  Flame,
  Wind,
  Cloud,
  Package,
  AlertTriangle,
  Thermometer,
  Wrench,
  Shield,
  ChevronDown,
  ChevronUp,
  Loader2,
  CheckCircle2,
  XCircle,
  Info,
} from "lucide-react";
import { cn } from "@/lib/utils";
import { ContentsItemPhoto } from "./ContentsItemPhoto";
import { useDraftIsSomeoneElses } from "@/lib/offline/use-capture-owner";
import { DraftAuthorLock } from "@/components/offline/DraftAuthorLock";
import { isNrpgEnabled } from "@/lib/flags/one-crm-flags";

// ─── Types ────────────────────────────────────────────────────────────────────

export type NIRClaimType =
  | "WATER"
  | "FIRE"
  | "MOULD"
  | "STORM"
  | "CONTENTS"
  | "BIOHAZARD"
  | "ODOUR"
  | "CARPET"
  | "HVAC"
  | "ASBESTOS";

interface NIRClaimAssessmentPanelProps {
  inspectionId: string;
  initialClaimType?: NIRClaimType | null;
  /** When set, claim type is fixed (e.g. from ClaimTypePicker) — chip row hidden. */
  lockedClaimType?: NIRClaimType | null;
  onClaimTypeChange?: (claimType: NIRClaimType) => void;
  /**
   * RA-7709: called when a save changes the water Category / Class pick —
   * `{ category, class }` when both are set, `null` when the pick is cleared.
   * The form feeds this into the Review & Submit preview and the draft save.
   */
  onWaterClassificationSaved?: (
    choice: { category: string; class: string } | null,
  ) => void;
  /** Merged into the assessment form when Quick Fill or similar pre-populates. */
  assessmentSeed?: Record<string, unknown> | null;
  complianceSeed?: Record<string, unknown> | null;
}

export type NIRClaimAssessmentPanelHandle = {
  persistAssessment: () => Promise<void>;
  persistCompliance: () => Promise<void>;
  persist: () => Promise<void>;
  /** RA-8330: true once the saved assessment and compliance records have
   *  loaded. Before that, persist() refuses rather than save a half-loaded form. */
  isReady: () => boolean;
  /** RA-8359: true when a read of the saved records failed. The panel shows
   *  the error and a Try again action instead of an empty form. */
  loadFailed: () => boolean;
  /** RA-8359: re-runs every read that failed. Resolves to isReady(). */
  reload: () => Promise<boolean>;
  applyQuickFillSeed: (seed: {
    assessment?: Record<string, unknown>;
    compliance?: Record<string, unknown>;
  }) => void;
};

/** "CAT_2" / "CLASS_3" on a water record → { category: "2", class: "3" }. */
function waterChoice(
  record: Record<string, unknown> | null | undefined,
): { category: string; class: string } | null {
  const cat = record?.waterCategory;
  const cls = record?.damageClass;
  return typeof cat === "string" && cat && typeof cls === "string" && cls
    ? { category: cat.replace("CAT_", ""), class: cls.replace("CLASS_", "") }
    : null;
}

// ─── Claim type metadata ──────────────────────────────────────────────────────

/** The lab fields the third-party report confirm can write (RA-7687, the one
 *  list LAB_FIELDS), as the mould-remediation Save compares them: a value the
 *  record lacks is null. */
function labValuesOf(
  record: Record<string, unknown> | null | undefined,
): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const key of LAB_FIELDS) out[key] = record?.[key] ?? null;
  return out;
}

/** One comparable form of a lab value: a blank is null, a date is its day. */
function labComparable(key: string, v: unknown): string | null {
  if (v === null || v === undefined || v === "") return null;
  return key === "samplingDate" ? String(v).slice(0, 10) : String(v);
}

/**
 * A report confirm returned the lab values now stored. The one place the
 * outgoing form values and the values a Save names as loaded (`expectedLab`)
 * are brought together after a confirm: every stored value that changed, or
 * that this confirm applied, goes into the form and into the baseline at the
 * same moment, so the two cannot differ. A stored value that changed under an
 * unsaved local edit of the same field is a clash: nothing is adopted and the
 * caller tells the user to reload, so the Save is refused by the server and
 * never overwrites silently.
 */
export function adoptConfirmedLab(
  form: Record<string, unknown>,
  baseline: Record<string, unknown>,
  storedLab: Record<string, unknown>,
  appliedFields: string[],
): {
  clash: boolean;
  form: Record<string, unknown>;
  baseline: Record<string, unknown>;
} {
  const stored = labValuesOf(storedLab);
  const next = { ...form };
  for (const key of LAB_FIELDS) {
    const changed =
      labComparable(key, stored[key]) !== labComparable(key, baseline[key]);
    const applied = appliedFields.includes(key);
    if (!changed && !applied) continue;
    const edited =
      labComparable(key, form[key]) !== labComparable(key, baseline[key]);
    if (changed && !applied && edited) {
      return { clash: true, form, baseline };
    }
    next[key] = stored[key];
  }
  return { clash: false, form: next, baseline: stored };
}

const CLAIM_TYPES: {
  type: NIRClaimType;
  label: string;
  icon: React.ElementType;
  route: string;
  color: string;
}[] = [
  {
    type: "WATER",
    label: "Water",
    icon: Droplets,
    route: "water-damage-classification",
    color: "brand-harbour",
  },
  {
    type: "FIRE",
    label: "Fire / Smoke",
    icon: Flame,
    route: "fire-smoke-assessment",
    color: "orange",
  },
  {
    type: "MOULD",
    label: "Mould",
    icon: Wind,
    route: "mould-remediation",
    color: "green",
  },
  {
    type: "STORM",
    label: "Storm",
    icon: Cloud,
    route: "storm-damage",
    color: "blue",
  },
  {
    type: "CONTENTS",
    label: "Contents",
    icon: Package,
    route: "contents-pack-out",
    color: "purple",
  },
  {
    type: "BIOHAZARD",
    label: "Biohazard",
    icon: AlertTriangle,
    route: "biohazard-assessment",
    color: "red",
  },
  {
    type: "ODOUR",
    label: "Odour",
    icon: Wind,
    route: "fire-smoke-assessment",
    color: "yellow",
  },
  {
    type: "CARPET",
    label: "Carpet",
    icon: Wrench,
    route: "carpet-restoration",
    color: "amber",
  },
  {
    type: "HVAC",
    label: "HVAC",
    icon: Thermometer,
    route: "hvac-assessment",
    color: "teal",
  },
  {
    type: "ASBESTOS",
    label: "Asbestos",
    icon: Shield,
    route: "australian-compliance",
    color: "rose",
  },
];

// Tailwind compiles only class names it can read literally. The form header
// builds text-, bg- and dark:bg- classes from the claim colour at runtime, so
// the brand harbour versions are listed here for the compiler:
// text-brand-harbour-500 bg-brand-harbour-50 dark:bg-brand-harbour-900/10
const COLOR_MAP: Record<string, string> = {
  "brand-harbour": "bg-brand-harbour-100 dark:bg-brand-harbour-900/30 text-brand-harbour-700 dark:text-brand-harbour-300 ring-brand-harbour-400",
  orange:
    "bg-orange-100 dark:bg-orange-900/30 text-orange-700 dark:text-orange-300 ring-orange-400",
  green:
    "bg-success-subtle text-success-subtle-foreground ring-green-400",
  blue: "bg-info-subtle text-info-subtle-foreground ring-blue-400",
  purple:
    "bg-purple-100 dark:bg-purple-900/30 text-purple-700 dark:text-purple-300 ring-purple-400",
  red: "bg-destructive-subtle text-destructive-subtle-foreground ring-red-400",
  yellow:
    "bg-warning-subtle text-warning-subtle-foreground ring-yellow-400",
  amber:
    "bg-warning-subtle text-warning-subtle-foreground ring-amber-400",
  teal: "bg-teal-100 dark:bg-teal-900/30 text-teal-700 dark:text-teal-300 ring-teal-400",
  rose: "bg-destructive-subtle text-destructive-subtle-foreground ring-rose-400",
};

// ─── Small helpers ─────────────────────────────────────────────────────────────

function FieldRow({
  label,
  children,
  hint,
}: {
  label: string;
  children: React.ReactNode;
  hint?: string;
}) {
  return (
    <div className="grid grid-cols-3 gap-3 items-start py-2.5 border-b border-neutral-100 dark:border-slate-800 last:border-0">
      <div className="col-span-1">
        <label className="text-xs font-medium text-neutral-600 dark:text-slate-400">
          {label}
        </label>
        {hint && (
          <p className="text-xs text-neutral-600 dark:text-slate-500 mt-0.5">
            {hint}
          </p>
        )}
      </div>
      <div className="col-span-2">{children}</div>
    </div>
  );
}

function Select({
  value,
  onChange,
  options,
  placeholder = "Select…",
}: {
  value: string;
  onChange: (v: string) => void;
  options: { value: string; label: string }[];
  placeholder?: string;
}) {
  return (
    <select
      value={value}
      onChange={(e) => onChange(e.target.value)}
      className="w-full text-sm px-3 py-1.5 rounded-lg border border-neutral-200 dark:border-slate-700 bg-white dark:bg-slate-900 text-neutral-800 dark:text-slate-200 focus:outline-none focus:ring-2 focus:ring-brand-harbour-500/30"
    >
      <option value="">{placeholder}</option>
      {options.map((o) => (
        <option key={o.value} value={o.value}>
          {o.label}
        </option>
      ))}
    </select>
  );
}

function Input({
  value,
  onChange,
  type = "text",
  placeholder,
  min,
  max,
  step,
  ariaLabel,
  list,
}: {
  value: string | number;
  onChange: (v: string) => void;
  type?: string;
  placeholder?: string;
  min?: number;
  max?: number;
  step?: number | "any";
  ariaLabel?: string;
  list?: string;
}) {
  return (
    <input
      type={type}
      value={value}
      aria-label={ariaLabel}
      list={list}
      onChange={(e) => onChange(e.target.value)}
      placeholder={placeholder}
      min={min}
      max={max}
      step={step}
      className="w-full text-sm px-3 py-1.5 rounded-lg border border-neutral-200 dark:border-slate-700 bg-white dark:bg-slate-900 text-neutral-800 dark:text-slate-200 focus:outline-none focus:ring-2 focus:ring-brand-harbour-500/30"
    />
  );
}

function Toggle({
  value,
  onChange,
}: {
  value: boolean;
  onChange: (v: boolean) => void;
}) {
  return (
    <button
      type="button"
      onClick={() => onChange(!value)}
      className={cn(
        "relative inline-flex h-6 w-11 items-center rounded-full transition-colors focus:outline-none",
        value ? "bg-brand-harbour-500" : "bg-neutral-300 dark:bg-slate-600",
      )}
    >
      <span
        className={cn(
          "inline-block h-4 w-4 transform rounded-full bg-white shadow-sm transition-transform",
          value ? "translate-x-6" : "translate-x-1",
        )}
      />
    </button>
  );
}

function GateBadge({ ok, label }: { ok: boolean; label: string }) {
  return (
    <div
      className={cn(
        "flex items-center gap-1.5 px-2.5 py-1 rounded-full text-xs font-medium",
        ok
          ? "bg-success-subtle text-success-subtle-foreground"
          : "bg-neutral-100 dark:bg-slate-800 text-neutral-600 dark:text-slate-400",
      )}
    >
      {ok ? <CheckCircle2 size={12} /> : <XCircle size={12} />}
      {label}
    </div>
  );
}

// ─── Per-claim-type form sections ─────────────────────────────────────────────

function WaterForm({
  data,
  onChange,
}: {
  data: Record<string, unknown>;
  onChange: (k: string, v: unknown) => void;
}) {
  return (
    <div className="grid grid-cols-1 lg:grid-cols-2 lg:gap-x-10">
      <FieldRow label="Water Category">
        <Select
          value={(data.waterCategory as string) || ""}
          onChange={(v) => onChange("waterCategory", v || null)}
          options={[
            { value: "CAT_1", label: "Cat 1 — Clean Water" },
            { value: "CAT_2", label: "Cat 2 — Grey Water" },
            { value: "CAT_3", label: "Cat 3 — Black Water" },
          ]}
        />
      </FieldRow>
      <FieldRow label="Damage Class">
        <Select
          value={(data.damageClass as string) || ""}
          onChange={(v) => onChange("damageClass", v || null)}
          options={[
            { value: "CLASS_1", label: "Class 1 — Slow Evaporation" },
            { value: "CLASS_2", label: "Class 2 — Fast Evaporation" },
            { value: "CLASS_3", label: "Class 3 — Fastest Evaporation" },
            { value: "CLASS_4", label: "Class 4 — Specialty Drying" },
          ]}
        />
      </FieldRow>
      <FieldRow label="Loss Source Type">
        <Select
          value={(data.lossSourceType as string) || ""}
          onChange={(v) => onChange("lossSourceType", v || null)}
          options={[
            { value: "PLUMBING", label: "Plumbing" },
            { value: "ROOF", label: "Roof" },
            { value: "APPLIANCE", label: "Appliance" },
            { value: "FLOOD", label: "Flood" },
            { value: "GROUNDWATER", label: "Groundwater" },
            { value: "CONDENSATION", label: "Condensation" },
            { value: "HVAC", label: "HVAC" },
            { value: "UNKNOWN", label: "Unknown" },
          ]}
        />
      </FieldRow>
      <FieldRow label="Loss Source Identified">
        <Toggle
          value={!!data.lossSourceIdentified}
          onChange={(v) => onChange("lossSourceIdentified", v)}
        />
      </FieldRow>
      <FieldRow label="Loss Source Addressed">
        <Toggle
          value={!!data.lossSourceAddressed}
          onChange={(v) => onChange("lossSourceAddressed", v)}
        />
      </FieldRow>
      <FieldRow label="Hours of Exposure" hint="IICRC S500 §6.3">
        <Input
          type="number"
          value={(data.hoursOfExposure as number) || ""}
          onChange={(v) =>
            onChange("hoursOfExposure", v ? parseFloat(v) : null)
          }
          min={0}
          step={0.5}
          placeholder="e.g. 24"
        />
      </FieldRow>
    </div>
  );
}

function FireSmokeForm({
  data,
  onChange,
  odourOnly = false,
}: {
  data: Record<string, unknown>;
  onChange: (k: string, v: unknown) => void;
  odourOnly?: boolean;
}) {
  return (
    <>
      {!odourOnly && (
        <>
          <FieldRow label="Smoke Residue Type" hint="IICRC S700:2025">
            <Select
              value={(data.smokeResidueType as string) || ""}
              onChange={(v) => onChange("smokeResidueType", v || null)}
              options={[
                { value: "DRY", label: "Dry — Fast-burning / high-temp" },
                { value: "WET", label: "Wet — Smouldering / low-temp" },
                { value: "PROTEIN", label: "Protein — Cooking residue" },
                { value: "FUEL_OIL", label: "Fuel oil — Furnace / heating" },
              ]}
            />
          </FieldRow>
          <FieldRow label="Residue Location">
            <Input
              value={(data.residueLocation as string) || ""}
              onChange={(v) => onChange("residueLocation", v || null)}
              placeholder="e.g. Ceiling voids, HVAC returns"
            />
          </FieldRow>
          <FieldRow label="Char Depth (mm)" hint="IICRC S700:2025 §3.1">
            <Input
              type="number"
              value={(data.charringDepthMm as number) || ""}
              onChange={(v) =>
                onChange("charringDepthMm", v ? parseFloat(v) : null)
              }
              min={0}
              step={0.5}
              placeholder="e.g. 3.5"
            />
          </FieldRow>
          <FieldRow label="Structural Stability">
            <Select
              value={(data.structuralStability as string) || ""}
              onChange={(v) => onChange("structuralStability", v || null)}
              options={[
                { value: "SAFE", label: "Safe — No concerns" },
                {
                  value: "UNCERTAIN",
                  label: "Uncertain — Pending assessment",
                },
                {
                  value: "COMPROMISED",
                  label: "Compromised — Engineer required",
                },
              ]}
            />
          </FieldRow>
          <FieldRow label="Electrical Disconnected">
            <Toggle
              value={!!data.electricalDisconnectVerified}
              onChange={(v) => onChange("electricalDisconnectVerified", v)}
            />
          </FieldRow>
          <FieldRow label="Gas Shut Off">
            <Toggle
              value={!!data.gasShutoffVerified}
              onChange={(v) => onChange("gasShutoffVerified", v)}
            />
          </FieldRow>
          <FieldRow label="HVAC Affected">
            <Toggle
              value={!!data.hvacAffected}
              onChange={(v) => onChange("hvacAffected", v)}
            />
          </FieldRow>
          <FieldRow label="Surface pH" hint="0–14">
            <Input
              type="number"
              value={(data.surfacePH as number) || ""}
              onChange={(v) =>
                onChange("surfacePH", v ? parseFloat(v) : null)
              }
              min={0}
              max={14}
              step={0.1}
              placeholder="e.g. 4.2"
            />
          </FieldRow>
        </>
      )}
      <FieldRow
        label="Odour Severity"
        hint="0=None … 10=Extreme (IICRC S700)"
      >
        <Input
          type="number"
          value={
            data.odourSeverityScore != null
              ? String(data.odourSeverityScore)
              : ""
          }
          onChange={(v) =>
            onChange("odourSeverityScore", v !== "" ? parseInt(v) : null)
          }
          min={0}
          max={10}
          placeholder="0–10"
        />
      </FieldRow>
      <FieldRow label="Odour Type">
        <Select
          value={(data.odourType as string) || ""}
          onChange={(v) => onChange("odourType", v || null)}
          options={[
            { value: "SMOKE", label: "Smoke" },
            { value: "PROTEIN", label: "Protein" },
            { value: "CHEMICAL", label: "Chemical" },
            { value: "FUEL", label: "Fuel" },
          ]}
        />
      </FieldRow>
    </>
  );
}

function MouldForm({
  data,
  onChange,
}: {
  data: Record<string, unknown>;
  onChange: (k: string, v: unknown) => void;
}) {
  return (
    <>
      <FieldRow
        label="Condition Level"
        hint="Assessor entry only (IICRC S520:2024 Condition 1–3)"
      >
        <Select
          value={(data.mouldConditionLevel as string) || ""}
          onChange={(v) => onChange("mouldConditionLevel", v || null)}
          options={[
            {
              value: "CONDITION_1",
              label: "Condition 1 — Normal fungal ecology",
            },
            {
              value: "CONDITION_2",
              label: "Condition 2 — Settled spores / fragments",
            },
            {
              value: "CONDITION_3",
              label: "Condition 3 — Actual growth present",
            },
          ]}
        />
      </FieldRow>
      <FieldRow label="Visible Growth Observed">
        <Toggle
          value={!!data.visibleGrowthObserved}
          onChange={(v) => onChange("visibleGrowthObserved", v)}
        />
      </FieldRow>
      <FieldRow label="Affected Area (m²)">
        <Input
          type="number"
          value={(data.affectedAreaM2 as number) || ""}
          onChange={(v) => onChange("affectedAreaM2", v ? parseFloat(v) : null)}
          min={0}
          step={0.1}
          placeholder="e.g. 12.5"
        />
      </FieldRow>
      <FieldRow label="Moisture Source Identified">
        <Toggle
          value={!!data.moistureSourceIdentified}
          onChange={(v) => onChange("moistureSourceIdentified", v)}
        />
      </FieldRow>
      <FieldRow label="Root Cause Addressed">
        <Toggle
          value={!!data.rootCauseAddressed}
          onChange={(v) => onChange("rootCauseAddressed", v)}
        />
      </FieldRow>
      <FieldRow label="Containment Barrier Material">
        <Input
          value={(data.containmentBarrierMaterial as string) || ""}
          onChange={(v) => onChange("containmentBarrierMaterial", v || null)}
          placeholder="e.g. 6-mil poly sheeting"
        />
      </FieldRow>
      <FieldRow
        label="Pressure Differential (Pa)"
        hint="IICRC S520:2024 §9 — target −2.5 Pa"
      >
        <Input
          type="number"
          value={(data.pressureDifferentialPa as number) || ""}
          onChange={(v) =>
            onChange("pressureDifferentialPa", v ? parseFloat(v) : null)
          }
          step={0.1}
          placeholder="e.g. −2.5"
        />
      </FieldRow>
      <FieldRow label="Air Changes / Hour" hint="IICRC S520:2024 — minimum 6">
        <Input
          type="number"
          value={(data.airChangesPerHour as number) || ""}
          onChange={(v) =>
            onChange("airChangesPerHour", v ? parseFloat(v) : null)
          }
          min={0}
          step={0.5}
          placeholder="e.g. 6"
        />
      </FieldRow>
      <FieldRow label="Air Sampling Required">
        <Toggle
          value={!!data.airSamplingRequired}
          onChange={(v) => onChange("airSamplingRequired", v)}
        />
      </FieldRow>
      {LAB_FIELDS.map((field) => (
        <LabFieldRow
          key={field}
          field={field}
          value={data[field]}
          onChange={onChange}
        />
      ))}
      <FieldRow
        label="Clearance criterion"
        hint="As set by the independent professional"
      >
        <Input
          ariaLabel="Clearance criterion"
          value={(data.clearanceCriterion as string) || ""}
          onChange={(v) => onChange("clearanceCriterion", v || null)}
          placeholder="e.g. Indoor/outdoor ratio below 1"
        />
      </FieldRow>
    </>
  );
}

/** Common genera offered as suggestions only: the box takes any text, so a
 *  spore type the report reader saved is shown and sent back as it is. */
const SPORE_TYPE_SUGGESTIONS = [
  "Cladosporium",
  "Aspergillus / Penicillium",
  "Stachybotrys",
  "Alternaria",
  "Chaetomium",
  "Mixed",
];

const LAB_FIELD_HINTS: Partial<Record<LabField, string>> = {
  sporeType: "Laboratory result",
  sporeCountPreRemediation: "spores/m³",
  sporeCountPostRemediation: "spores/m³",
  outdoorBaselineCount: "spores/m³, outdoor reference sample",
};

/**
 * RA-8642: one box per lab field, rendered from LAB_FIELDS, the same list the
 * third-party report reader writes. A field in that list always has a box, so
 * results can be entered by hand when a read fails. Counts keep 0 and
 * decimals (Float columns); the sampling date is a day, sent as UTC midnight
 * as the save route expects.
 */
function LabFieldRow({
  field,
  value,
  onChange,
}: {
  field: LabField;
  value: unknown;
  onChange: (k: string, v: unknown) => void;
}) {
  const label = LAB_FIELD_LABELS[field];
  let input: React.ReactNode;
  if (NUMERIC_LAB_FIELDS.includes(field)) {
    input = (
      <Input
        type="number"
        ariaLabel={label}
        value={typeof value === "number" ? value : ""}
        onChange={(v) => {
          const n = v.trim() === "" ? null : Number(v);
          onChange(field, n !== null && Number.isFinite(n) ? n : null);
        }}
        min={0}
        step="any"
        placeholder="e.g. 850"
      />
    );
  } else if (field === "samplingDate") {
    input = (
      <Input
        type="date"
        ariaLabel={label}
        value={typeof value === "string" ? value.slice(0, 10) : ""}
        onChange={(v) => onChange(field, v ? `${v}T00:00:00.000Z` : null)}
      />
    );
  } else {
    const listId = field === "sporeType" ? "mould-spore-type-options" : undefined;
    input = (
      <>
        <Input
          ariaLabel={label}
          list={listId}
          value={typeof value === "string" ? value : ""}
          onChange={(v) => onChange(field, v || null)}
          placeholder={field === "sporeType" ? "e.g. Cladosporium" : undefined}
        />
        {listId && (
          <datalist id={listId}>
            {SPORE_TYPE_SUGGESTIONS.map((s) => (
              <option key={s} value={s} />
            ))}
          </datalist>
        )}
      </>
    );
  }
  return (
    <FieldRow label={label} hint={LAB_FIELD_HINTS[field]}>
      {input}
    </FieldRow>
  );
}

function StormForm({
  data,
  onChange,
}: {
  data: Record<string, unknown>;
  onChange: (k: string, v: unknown) => void;
}) {
  return (
    <>
      <FieldRow label="BOM Event Reference">
        <Input
          value={(data.bomEventReference as string) || ""}
          onChange={(v) => onChange("bomEventReference", v || null)}
          placeholder="e.g. IDQ20260329"
        />
      </FieldRow>
      <FieldRow label="Event Type">
        <Select
          value={(data.eventType as string) || ""}
          onChange={(v) => onChange("eventType", v || null)}
          options={[
            { value: "STORM", label: "Thunderstorm" },
            { value: "CYCLONE", label: "Cyclone / Tropical system" },
            { value: "HAIL", label: "Hailstorm" },
            { value: "DOWNBURST", label: "Downburst / Microburst" },
            { value: "TORNADO", label: "Tornado" },
          ]}
        />
      </FieldRow>
      <FieldRow label="Wind Speed (km/h)">
        <Input
          type="number"
          value={(data.windSpeedKmh as number) || ""}
          onChange={(v) => onChange("windSpeedKmh", v ? parseFloat(v) : null)}
          min={0}
          step={1}
          placeholder="e.g. 120"
        />
      </FieldRow>
      <FieldRow label="Roof Material">
        <Select
          value={(data.roofMaterialType as string) || ""}
          onChange={(v) => onChange("roofMaterialType", v || null)}
          options={[
            { value: "COLORBOND", label: "Colorbond / Steel" },
            { value: "TERRACOTTA", label: "Terracotta / Concrete tile" },
            { value: "SHINGLES", label: "Shingles" },
            { value: "METAL", label: "Corrugated metal" },
            { value: "OTHER", label: "Other" },
          ]}
        />
      </FieldRow>
      <FieldRow label="Roof Damage Area (m²)">
        <Input
          type="number"
          value={(data.roofDamageAreaM2 as number) || ""}
          onChange={(v) =>
            onChange("roofDamageAreaM2", v ? parseFloat(v) : null)
          }
          min={0}
          step={0.5}
          placeholder="e.g. 45"
        />
      </FieldRow>
      <FieldRow label="Damage Penetration">
        <Select
          value={(data.damagePenetration as string) || ""}
          onChange={(v) => onChange("damagePenetration", v || null)}
          options={[
            { value: "SURFACE", label: "Surface — Cosmetic only" },
            { value: "PARTIAL", label: "Partial — Some penetration" },
            { value: "FULL", label: "Full — Complete breach" },
          ]}
        />
      </FieldRow>
      <FieldRow label="Water Ingress Points">
        <Input
          value={(data.waterIngressPoints as string) || ""}
          onChange={(v) => onChange("waterIngressPoints", v || null)}
          placeholder="e.g. Ridge cap, valley, gutter joins"
        />
      </FieldRow>
      <FieldRow label="Water Category">
        <Select
          value={(data.waterCategory as string) || ""}
          onChange={(v) => onChange("waterCategory", v || null)}
          options={[
            { value: "CAT_1", label: "Cat 1 — Clean (rainwater)" },
            { value: "CAT_2", label: "Cat 2 — Grey Water" },
            { value: "CAT_3", label: "Cat 3 — Black Water" },
          ]}
        />
      </FieldRow>
      <FieldRow label="Engineer Clearance Required">
        <Toggle
          value={!!data.engineerClearanceRequired}
          onChange={(v) => onChange("engineerClearanceRequired", v)}
        />
      </FieldRow>
      <FieldRow label="Emergency Tarping Done">
        <Toggle
          value={!!data.emergencyTarpingCompleted}
          onChange={(v) => onChange("emergencyTarpingCompleted", v)}
        />
      </FieldRow>
      {data.emergencyTarpingCompleted && (
        <FieldRow label="Tarping Area (m²)">
          <Input
            type="number"
            value={(data.emergencyTarpingM2 as number) || ""}
            onChange={(v) =>
              onChange("emergencyTarpingM2", v ? parseFloat(v) : null)
            }
            min={0}
            step={0.5}
            placeholder="e.g. 30"
          />
        </FieldRow>
      )}
      <FieldRow label="Asbestos Risk Flag">
        <Toggle
          value={!!data.asbestosRiskFlag}
          onChange={(v) => onChange("asbestosRiskFlag", v)}
        />
      </FieldRow>
    </>
  );
}

// RA-8533: the Contents form sends the contents-pack-out route's own field
// names, built from the shared schema module. Before this it sent `itemName` /
// `condition`, the route required `itemDescription`, and every add got a 400.
const CONDITION_GRADE_OPTIONS = CONDITION_GRADES.map((g) => ({
  value: g,
  label: CONDITION_GRADE_LABELS[g],
}));
const PACK_OUT_DECISION_OPTIONS = [...DISPOSITION_OPTIONS];

type ContentsItemDraft = {
  itemDescription: string;
  make: string;
  model: string;
  serialNumber: string;
  ageYears: string;
  conditionPreLoss: string;
  conditionPostLoss: string;
  packOutDecision: string;
  packOutTag: string;
  replacementValueAud: string;
  /** RA-8537: a verified photo URL from the job's photo upload, or "". */
  beforePhotoUrl: string;
};

const EMPTY_CONTENTS_DRAFT: ContentsItemDraft = {
  itemDescription: "",
  make: "",
  model: "",
  serialNumber: "",
  ageYears: "",
  conditionPreLoss: "",
  conditionPostLoss: "",
  packOutDecision: "",
  packOutTag: "",
  replacementValueAud: "",
  beforePhotoUrl: "",
};

/** Builds the POST body: only schema fields, blanks omitted, numbers parsed. */
function buildContentsPackOutBody(draft: ContentsItemDraft): PackOutItemInput {
  const text = (v: string) => (v.trim() ? v.trim() : undefined);
  const body: PackOutItemInput = {
    itemDescription: draft.itemDescription.trim(),
    make: text(draft.make),
    model: text(draft.model),
    serialNumber: text(draft.serialNumber),
    conditionPreLoss: text(
      draft.conditionPreLoss,
    ) as PackOutItemInput["conditionPreLoss"],
    conditionPostLoss: text(
      draft.conditionPostLoss,
    ) as PackOutItemInput["conditionPostLoss"],
    packOutDecision: text(
      draft.packOutDecision,
    ) as PackOutItemInput["packOutDecision"],
    packOutTag: text(draft.packOutTag),
    beforePhotoUrl: text(draft.beforePhotoUrl),
  };
  const age = parseInt(draft.ageYears, 10);
  if (Number.isFinite(age) && age >= 0) body.ageYears = age;
  const value = parseFloat(draft.replacementValueAud);
  if (Number.isFinite(value) && value >= 0) body.replacementValueAud = value;
  return Object.fromEntries(
    Object.entries(body).filter(([, v]) => v !== undefined),
  ) as PackOutItemInput;
}

function ContentsNewItemForm({
  inspectionId,
  onAdd,
}: {
  inspectionId: string;
  onAdd: (item: PackOutItemInput) => Promise<boolean>;
}) {
  const [form, setForm] = useState<ContentsItemDraft>(EMPTY_CONTENTS_DRAFT);

  const handleChange = (k: keyof ContentsItemDraft, v: string) =>
    setForm((p) => ({ ...p, [k]: v }));

  const handleAdd = async () => {
    if (!form.itemDescription.trim() || !form.packOutDecision) {
      toast.error("Item description and disposition are required");
      return;
    }
    // Keep what the technician typed if the save is refused.
    if (await onAdd(buildContentsPackOutBody(form))) {
      setForm(EMPTY_CONTENTS_DRAFT);
    }
  };

  const field = (
    key: keyof ContentsItemDraft,
    label: string,
    placeholder?: string,
  ) => (
    <div>
      <label className="text-xs text-neutral-500 mb-1 block">{label}</label>
      <Input
        value={form[key]}
        onChange={(v) => handleChange(key, v)}
        placeholder={placeholder}
      />
    </div>
  );

  return (
    <div className="p-4 rounded-xl border border-dashed border-neutral-200 dark:border-slate-700 space-y-3 mt-2">
      <p className="text-xs font-semibold text-neutral-600 dark:text-slate-400 uppercase tracking-wide">
        Add Pack-Out Item
      </p>
      <div className="grid grid-cols-2 gap-2">
        {field(
          "itemDescription",
          "Item description *",
          "e.g. Front-loader washing machine",
        )}
        {field("make", "Make", "e.g. Samsung")}
        {field("model", "Model", "e.g. WW80T554DAW")}
        {field("serialNumber", "Serial number")}
        {field("packOutTag", "Pack-out tag", "e.g. BOX-014")}
        <div>
          <label className="text-xs text-neutral-500 mb-1 block">
            Age (years)
          </label>
          <Input
            type="number"
            value={form.ageYears}
            onChange={(v) => handleChange("ageYears", v)}
            min={0}
            step={1}
          />
        </div>
        <div>
          <label className="text-xs text-neutral-500 mb-1 block">
            Condition before loss
          </label>
          <Select
            value={form.conditionPreLoss}
            onChange={(v) => handleChange("conditionPreLoss", v)}
            options={CONDITION_GRADE_OPTIONS}
          />
        </div>
        <div>
          <label className="text-xs text-neutral-500 mb-1 block">
            Condition after loss
          </label>
          <Select
            value={form.conditionPostLoss}
            onChange={(v) => handleChange("conditionPostLoss", v)}
            options={CONDITION_GRADE_OPTIONS}
          />
        </div>
        <div>
          <label className="text-xs text-neutral-500 mb-1 block">
            Disposition *
          </label>
          <Select
            value={form.packOutDecision}
            onChange={(v) => handleChange("packOutDecision", v)}
            options={PACK_OUT_DECISION_OPTIONS}
          />
        </div>
        <div>
          <label className="text-xs text-neutral-500 mb-1 block">
            Replacement Value (AUD)
          </label>
          <Input
            type="number"
            value={form.replacementValueAud}
            onChange={(v) => handleChange("replacementValueAud", v)}
            min={0}
            step={10}
            placeholder="e.g. 850"
          />
        </div>
      </div>
      <ContentsItemPhoto
        inspectionId={inspectionId}
        stage="before"
        itemDescription={form.itemDescription}
        url={form.beforePhotoUrl || null}
        onChange={(url) => {
          handleChange("beforePhotoUrl", url ?? "");
          return true;
        }}
      />
      <button
        type="button"
        onClick={handleAdd}
        className="px-4 py-1.5 rounded-lg bg-brand-harbour-500 hover:bg-brand-harbour-600 text-white text-sm font-medium transition-colors"
      >
        Add Item
      </button>
    </div>
  );
}

function BiohazardForm({
  data,
  onChange,
}: {
  data: Record<string, unknown>;
  onChange: (k: string, v: unknown) => void;
}) {
  return (
    <>
      <FieldRow label="Biohazard Type">
        <Select
          value={(data.biohazardType as string) || ""}
          onChange={(v) => onChange("biohazardType", v || null)}
          options={[
            { value: "SEWAGE_CAT3", label: "Sewage (Cat 3)" },
            { value: "BLOOD", label: "Blood" },
            { value: "BODILY_FLUIDS", label: "Bodily Fluids" },
            { value: "CRIME_SCENE", label: "Crime Scene" },
            { value: "UNATTENDED_DEATH", label: "Unattended Death" },
          ]}
        />
      </FieldRow>
      <FieldRow label="Contamination Area (m²)">
        <Input
          type="number"
          value={(data.contaminationAreaM2 as number) || ""}
          onChange={(v) =>
            onChange("contaminationAreaM2", v ? parseFloat(v) : null)
          }
          min={0}
          step={0.1}
          placeholder="e.g. 8.5"
        />
      </FieldRow>
      <FieldRow
        label="ATP Reading Pre (RLU)"
        hint="IICRC S540 — ≤100 general; ≤25 food-contact"
      >
        <Input
          type="number"
          value={(data.atpReadingPre as number) || ""}
          onChange={(v) => onChange("atpReadingPre", v ? parseFloat(v) : null)}
          min={0}
          placeholder="e.g. 450"
        />
      </FieldRow>
      <FieldRow label="ATP Reading Post (RLU)">
        <Input
          type="number"
          value={(data.atpReadingPost as number) || ""}
          onChange={(v) => onChange("atpReadingPost", v ? parseFloat(v) : null)}
          min={0}
          placeholder="e.g. 22"
        />
      </FieldRow>
      <FieldRow label="SWMS Completed">
        <Toggle
          value={!!data.swmsCompleted}
          onChange={(v) => onChange("swmsCompleted", v)}
        />
      </FieldRow>
      <FieldRow label="PPE Level" hint="Safe Work Australia">
        <Select
          value={(data.ppeLevel as string) || ""}
          onChange={(v) => onChange("ppeLevel", v || null)}
          options={[
            {
              value: "LEVEL_1",
              label: "Level 1 — Minimal (gloves + surgical mask)",
            },
            { value: "LEVEL_2", label: "Level 2 — P2 respirator + coverall" },
            {
              value: "LEVEL_3",
              label: "Level 3 — Full face respirator + positive pressure",
            },
          ]}
        />
      </FieldRow>
      <FieldRow label="Waste Manifest ID">
        <Input
          value={(data.wasteDisposalManifestId as string) || ""}
          onChange={(v) => onChange("wasteDisposalManifestId", v || null)}
          placeholder="e.g. NSW-BIO-2026-0042"
        />
      </FieldRow>
      <FieldRow label="Disposal Facility Licence">
        <Input
          value={(data.disposalFacilityLicense as string) || ""}
          onChange={(v) => onChange("disposalFacilityLicense", v || null)}
          placeholder="e.g. EPL 12345"
        />
      </FieldRow>
    </>
  );
}

function CarpetForm({
  data,
  onChange,
}: {
  data: Record<string, unknown>;
  onChange: (k: string, v: unknown) => void;
}) {
  return (
    <>
      <FieldRow label="Fibre Type">
        <Select
          value={(data.fiberType as string) || ""}
          onChange={(v) => onChange("fiberType", v || null)}
          options={[
            { value: "WOOL", label: "Wool" },
            { value: "NYLON", label: "Nylon" },
            { value: "POLYESTER", label: "Polyester" },
            { value: "POLYPROPYLENE", label: "Polypropylene" },
            { value: "OTHER", label: "Other" },
          ]}
        />
      </FieldRow>
      <FieldRow label="Pile Type">
        <Select
          value={(data.pileType as string) || ""}
          onChange={(v) => onChange("pileType", v || null)}
          options={[
            { value: "CUT", label: "Cut pile" },
            { value: "LOOP", label: "Loop pile" },
            { value: "CUT_LOOP", label: "Cut / Loop combination" },
            { value: "FRIEZE", label: "Frieze (textured)" },
          ]}
        />
      </FieldRow>
      <FieldRow label="Standing Water (hours)">
        <Input
          type="number"
          value={(data.standingWaterHours as number) || ""}
          onChange={(v) =>
            onChange("standingWaterHours", v ? parseFloat(v) : null)
          }
          min={0}
          step={0.5}
          placeholder="e.g. 4.5"
        />
      </FieldRow>
      <FieldRow label="Extraction Rate (L/hr)">
        <Input
          type="number"
          value={(data.extractionRateLitresPerHour as number) || ""}
          onChange={(v) =>
            onChange("extractionRateLitresPerHour", v ? parseFloat(v) : null)
          }
          min={0}
          step={0.5}
          placeholder="e.g. 120"
        />
      </FieldRow>
      <FieldRow label="Extraction Passes">
        <Input
          type="number"
          value={(data.extractionPasses as number) || ""}
          onChange={(v) => onChange("extractionPasses", v ? parseInt(v) : null)}
          min={1}
          placeholder="e.g. 3"
        />
      </FieldRow>
      <FieldRow
        label="Residual Moisture After Extraction (%)"
        hint="IICRC S100"
      >
        <Input
          type="number"
          value={(data.residualMoisturePostExtraction as number) || ""}
          onChange={(v) =>
            onChange("residualMoisturePostExtraction", v ? parseFloat(v) : null)
          }
          min={0}
          max={100}
          step={0.1}
          placeholder="e.g. 35"
        />
      </FieldRow>
      <FieldRow label="Final Moisture (%)">
        <Input
          type="number"
          value={(data.finalMoisturePercent as number) || ""}
          onChange={(v) =>
            onChange("finalMoisturePercent", v ? parseFloat(v) : null)
          }
          min={0}
          max={100}
          step={0.1}
          placeholder="e.g. 12"
        />
      </FieldRow>
      <FieldRow label="Stain Type">
        <Input
          value={(data.stainType as string) || ""}
          onChange={(v) => onChange("stainType", v || null)}
          placeholder="e.g. Red wine, pet urine"
        />
      </FieldRow>
      <FieldRow
        label="Stain pH"
        hint="Wool ≤8.5; avoid alkaline >pH10 on polyester"
      >
        <Input
          type="number"
          value={(data.stainPH as number) || ""}
          onChange={(v) => onChange("stainPH", v ? parseFloat(v) : null)}
          min={0}
          max={14}
          step={0.1}
          placeholder="e.g. 7.2"
        />
      </FieldRow>
      <FieldRow label="Stain Removal Result">
        <Select
          value={(data.stainRemovalResult as string) || ""}
          onChange={(v) => onChange("stainRemovalResult", v || null)}
          options={[
            { value: "COMPLETE", label: "Complete — Fully removed" },
            { value: "PARTIAL", label: "Partial — Residual staining" },
            { value: "UNSUCCESSFUL", label: "Unsuccessful — Total loss" },
          ]}
        />
      </FieldRow>
      <FieldRow label="Restoration Decision">
        <Input
          value={(data.restorationDecision as string) || ""}
          onChange={(v) => onChange("restorationDecision", v || null)}
          placeholder="e.g. Restore — Cat 1, wool, salvageable"
        />
      </FieldRow>
    </>
  );
}

function HVACForm({
  data,
  onChange,
}: {
  data: Record<string, unknown>;
  onChange: (k: string, v: unknown) => void;
}) {
  return (
    <>
      <FieldRow label="System Inspected">
        <Toggle
          value={!!data.hvacSystemInspected}
          onChange={(v) => onChange("hvacSystemInspected", v)}
        />
      </FieldRow>
      <FieldRow label="Duct Contamination Level">
        <Select
          value={(data.ductContaminationLevel as string) || ""}
          onChange={(v) => onChange("ductContaminationLevel", v || null)}
          options={[
            { value: "NONE", label: "None" },
            { value: "LIGHT", label: "Light" },
            { value: "MODERATE", label: "Moderate" },
            { value: "HEAVY", label: "Heavy" },
          ]}
        />
      </FieldRow>
      <FieldRow label="Visible Soot in Ducts">
        <Toggle
          value={!!data.visibleSootInDucts}
          onChange={(v) => onChange("visibleSootInDucts", v)}
        />
      </FieldRow>
      <FieldRow label="Smoke Odour in Ducts">
        <Toggle
          value={!!data.smokeOdourInDucts}
          onChange={(v) => onChange("smokeOdourInDucts", v)}
        />
      </FieldRow>
      <FieldRow label="Filter Condition">
        <Input
          value={(data.filterCondition as string) || ""}
          onChange={(v) => onChange("filterCondition", v || null)}
          placeholder="e.g. G4 filter — heavily sooted, replace"
        />
      </FieldRow>
      <FieldRow label="Coil Contamination Level">
        <Select
          value={(data.coilContaminationLevel as string) || ""}
          onChange={(v) => onChange("coilContaminationLevel", v || null)}
          options={[
            { value: "NONE", label: "None" },
            { value: "LIGHT", label: "Light" },
            { value: "MODERATE", label: "Moderate" },
            { value: "HEAVY", label: "Heavy" },
          ]}
        />
      </FieldRow>
      <FieldRow label="HVAC Cleaning Required">
        <Toggle
          value={!!data.hvacCleaningRequired}
          onChange={(v) => onChange("hvacCleaningRequired", v)}
        />
      </FieldRow>
      <FieldRow
        label="Insulation Resistance (MΩ)"
        hint="AS/NZS 3000 — minimum 1 MΩ"
      >
        <Input
          type="number"
          value={(data.insulationResistanceMegaohm as number) || ""}
          onChange={(v) =>
            onChange("insulationResistanceMegaohm", v ? parseFloat(v) : null)
          }
          min={0}
          step={0.1}
          placeholder="e.g. 100"
        />
      </FieldRow>
      <FieldRow label="Insulation Test Performed By">
        <Input
          value={(data.insulationTestPerformedBy as string) || ""}
          onChange={(v) => onChange("insulationTestPerformedBy", v || null)}
          placeholder="e.g. J. Smith — Lic. EL12345"
        />
      </FieldRow>
    </>
  );
}

function AsbestosForm({
  data,
  onChange,
}: {
  data: Record<string, unknown>;
  onChange: (k: string, v: unknown) => void;
}) {
  return (
    <>
      <div className="flex items-start gap-2 p-3 rounded-lg bg-rose-50 dark:bg-rose-900/20 border border-rose-200 dark:border-rose-800/50 mb-4">
        <AlertTriangle
          size={14}
          className="text-destructive mt-0.5 flex-shrink-0"
        />
        <p className="text-xs text-destructive">
          Safe Work Australia CoP 2024: for friable asbestos, Class A licence is
          mandatory. Work must halt until licensed assessor provides clearance
          certificate.
        </p>
      </div>
      <FieldRow
        label="Property Year Built"
        hint="Pre-1990 = asbestos assumed present"
      >
        <Input
          type="number"
          value={(data.propertyYearBuilt as number) || ""}
          onChange={(v) =>
            onChange("propertyYearBuilt", v ? parseInt(v) : null)
          }
          min={1800}
          max={2100}
          placeholder="e.g. 1978"
        />
      </FieldRow>
      <FieldRow label="Asbestos Risk Acknowledged">
        <Toggle
          value={!!data.asbestosRiskAcknowledged}
          onChange={(v) => onChange("asbestosRiskAcknowledged", v)}
        />
      </FieldRow>
      <FieldRow label="Friable Assessment">
        <Input
          value={(data.friableAssessment as string) || ""}
          onChange={(v) => onChange("friableAssessment", v || null)}
          placeholder="e.g. Non-friable ACM ceiling tiles, undisturbed — Class B removal"
        />
      </FieldRow>
      <FieldRow label="Work Halted">
        <Toggle
          value={!!data.workHalted}
          onChange={(v) => onChange("workHalted", v)}
        />
      </FieldRow>
      <FieldRow label="Licensed Assessor Name">
        <Input
          value={(data.licensedAssessorName as string) || ""}
          onChange={(v) => onChange("licensedAssessorName", v || null)}
          placeholder="e.g. J. Smith"
        />
      </FieldRow>
      <FieldRow label="Licensed Assessor Licence #">
        <Input
          value={(data.licensedAssessorLicense as string) || ""}
          onChange={(v) => onChange("licensedAssessorLicense", v || null)}
          placeholder="e.g. NSW-AHC-12345"
        />
      </FieldRow>
      <FieldRow label="Removal Quote (AUD)">
        <Input
          type="number"
          value={(data.removalQuoteAud as number) || ""}
          onChange={(v) =>
            onChange("removalQuoteAud", v ? parseFloat(v) : null)
          }
          min={0}
          step={100}
          placeholder="e.g. 4500"
        />
      </FieldRow>
    </>
  );
}

function AustralianComplianceForm({
  data,
  onChange,
  asbestosWarning,
}: {
  data: Record<string, unknown>;
  onChange: (k: string, v: unknown) => void;
  asbestosWarning?: string | null;
}) {
  const [open, setOpen] = useState(false);

  return (
    <div className="rounded-xl border border-neutral-200 dark:border-slate-700 overflow-hidden">
      <button
        type="button"
        onClick={() => setOpen((o) => !o)}
        className="w-full flex items-center justify-between px-4 py-3 bg-neutral-50 dark:bg-slate-800/60 hover:bg-neutral-100 dark:hover:bg-slate-800 transition-colors"
      >
        <div className="flex items-center gap-2">
          <Shield size={15} className="text-brand-harbour-500" />
          <span className="text-sm font-semibold text-neutral-700 dark:text-slate-200">
            Australian Compliance
          </span>
          <span className="text-xs text-neutral-600 dark:text-slate-500">
            Insurer · Technician credentials
          </span>
        </div>
        {open ? (
          <ChevronUp size={15} className="text-neutral-600 dark:text-neutral-400" />
        ) : (
          <ChevronDown size={15} className="text-neutral-600 dark:text-neutral-400" />
        )}
      </button>
      {open && (
        <div className="px-4 divide-y divide-neutral-100 dark:divide-slate-800 pb-2">
          {asbestosWarning && (
            <div className="flex items-start gap-2 py-3">
              <AlertTriangle
                size={14}
                className="text-amber-500 mt-0.5 flex-shrink-0"
              />
              <p className="text-xs text-amber-700 dark:text-amber-300">
                {asbestosWarning}
              </p>
            </div>
          )}
          <FieldRow label="Insurer Name">
            <Input
              value={(data.insurerName as string) || ""}
              onChange={(v) => onChange("insurerName", v || null)}
              placeholder="e.g. Allianz"
            />
          </FieldRow>
          <FieldRow label="Claim Number">
            <Input
              value={(data.claimNumber as string) || ""}
              onChange={(v) => onChange("claimNumber", v || null)}
              placeholder="e.g. ALZ-2026-123456"
            />
          </FieldRow>
          <FieldRow label="Loss Adjuster Name">
            <Input
              value={(data.lossAdjusterName as string) || ""}
              onChange={(v) => onChange("lossAdjusterName", v || null)}
              placeholder="e.g. J. Brown"
            />
          </FieldRow>
          <FieldRow label="Loss Adjuster Reference">
            <Input
              value={(data.lossAdjusterReference as string) || ""}
              onChange={(v) => onChange("lossAdjusterReference", v || null)}
              placeholder="e.g. LAJ-2026-0042"
            />
          </FieldRow>
          {/* RA-7660: dormant until NRPG is ready; saved values are untouched. */}
          {isNrpgEnabled() && (
            <FieldRow label="DR-NRPG Category">
              <Select
                value={(data.nrpgCategory as string) || ""}
                onChange={(v) => onChange("nrpgCategory", v || null)}
                options={[
                  { value: "SMALL", label: "Small — <$10k" },
                  { value: "MEDIUM", label: "Medium — $10k–$50k" },
                  { value: "LARGE", label: "Large — $50k–$250k" },
                  { value: "CATASTROPHIC", label: "Catastrophic — >$250k" },
                ]}
              />
            </FieldRow>
          )}
          <FieldRow label="State">
            <Select
              value={(data.state as string) || ""}
              onChange={(v) => onChange("state", v || null)}
              options={[
                { value: "NSW", label: "NSW" },
                { value: "VIC", label: "VIC" },
                { value: "QLD", label: "QLD" },
                { value: "WA", label: "WA" },
                { value: "SA", label: "SA" },
                { value: "TAS", label: "TAS" },
                { value: "ACT", label: "ACT" },
                { value: "NT", label: "NT" },
              ]}
            />
          </FieldRow>
          <FieldRow label="IICRC Certified Technician">
            <Toggle
              value={!!data.iicrcCertifiedTechnician}
              onChange={(v) => onChange("iicrcCertifiedTechnician", v)}
            />
          </FieldRow>
          <FieldRow label="Technician Certification">
            <Select
              value={(data.technicianCertification as string) || ""}
              onChange={(v) => onChange("technicianCertification", v || null)}
              options={[
                { value: "WRT", label: "WRT — Water Damage" },
                { value: "ASD", label: "ASD — Applied Structural Drying" },
                { value: "CMS", label: "CMS — Commercial Drying" },
                { value: "HST", label: "HST — Health & Safety" },
                { value: "OCT", label: "OCT — Odour Control" },
                { value: "CCT", label: "CCT — Carpet Cleaning" },
                { value: "MRS", label: "MRS — Mould Remediation" },
                { value: "OTHER", label: "Other" },
              ]}
            />
          </FieldRow>
          <FieldRow label="Technician Licence Number">
            <Input
              value={(data.technicianLicenseNumber as string) || ""}
              onChange={(v) => onChange("technicianLicenseNumber", v || null)}
              placeholder="e.g. IICRC-123456"
            />
          </FieldRow>
          <FieldRow label="Separate Invoice Required">
            <Toggle
              value={data.separateInvoiceRequired !== false}
              onChange={(v) => onChange("separateInvoiceRequired", v)}
            />
          </FieldRow>
        </div>
      )}
    </div>
  );
}

// ─── Load failure notice (RA-8359) ────────────────────────────────────────────

/** Shown in place of a form whose saved record could not be read, so a failed
 *  read never looks like "nothing entered yet" and cannot be typed over. */
function LoadFailedNotice({
  testId,
  what,
  retrying = false,
  onRetry,
}: {
  testId: string;
  what: string;
  retrying?: boolean;
  onRetry: () => void;
}) {
  return (
    <div
      role="alert"
      data-testid={testId}
      className="py-4 flex flex-col gap-3 text-sm text-neutral-700 dark:text-slate-200"
    >
      <div className="flex items-start gap-2">
        <AlertTriangle size={15} className="mt-0.5 shrink-0 text-amber-500" />
        <p>
          We couldn&apos;t load {what}. It is hidden so nothing can be saved over
          it. Check your connection, then press Try again. Save Draft also
          tries to load it again.
        </p>
      </div>
      <button
        type="button"
        onClick={onRetry}
        disabled={retrying}
        className="self-start inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg border border-neutral-300 dark:border-slate-600 text-xs font-medium hover:bg-neutral-100 dark:hover:bg-slate-800 disabled:opacity-50"
      >
        {retrying && <Loader2 size={13} className="animate-spin" />}
        Try again
      </button>
    </div>
  );
}

// ─── Main component ───────────────────────────────────────────────────────────

const NIRClaimAssessmentPanel = forwardRef<
  NIRClaimAssessmentPanelHandle,
  NIRClaimAssessmentPanelProps
>(function NIRClaimAssessmentPanel(
  {
    inspectionId,
    initialClaimType,
    lockedClaimType,
    onClaimTypeChange,
    onWaterClassificationSaved,
    assessmentSeed,
    complianceSeed,
  },
  ref,
) {
  // Last water Category / Class pick the server holds, as "cat/class" or null.
  const lastWaterChoice = useRef<string | null>(null);
  const [selectedType, setSelectedType] = useState<NIRClaimType | null>(
    lockedClaimType ?? initialClaimType ?? null,
  );
  const selectedTypeRef = useRef(selectedType);
  selectedTypeRef.current = selectedType;
  const [formData, setFormData] = useState<Record<string, unknown>>({});
  const [contentItems, setContentItems] = useState<Record<string, unknown>[]>(
    [],
  );
  const [complianceData, setComplianceData] = useState<Record<string, unknown>>(
    {},
  );
  // Writes read these. The loaders also set them at once, so a save that runs
  // straight after a re-read (RA-8359) sends the record just read, not the
  // form as it was before React re-rendered.
  const formDataRef = useRef(formData);
  formDataRef.current = formData;
  const complianceDataRef = useRef(complianceData);
  complianceDataRef.current = complianceData;
  // RA-7968: who made the unsaved edits in each form, fixed at the first one.
  // They are saved only as that person.
  const assessmentEditedBy = useRef<CaptureOwner | null>(null);
  const complianceEditedBy = useRef<CaptureOwner | null>(null);
  const assessmentIsSomeoneElses = useDraftIsSomeoneElses(() => assessmentEditedBy.current);
  const complianceIsSomeoneElses = useDraftIsSomeoneElses(() => complianceEditedBy.current);
  const [asbestosWarning, setAsbestosWarning] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  // RA-7687: the lab values this form loaded or last saved, sent with a Save
  // so the server refuses it if a report confirm changed any of them since,
  // instead of overwriting. And whether a report confirm is in flight, during
  // which the Save is held.
  const loadedLabRef = useRef<Record<string, unknown>>(labValuesOf(null));
  const reportConfirmInFlightRef = useRef(false);
  const [_saving, setSaving] = useState(false);
  const [_savingCompliance, setSavingCompliance] = useState(false);
  const [gates, setGates] = useState<Record<string, boolean>>({});
  // RA-8330: the Quick Fill seed must survive the first load. A claim with no
  // saved record (404) starts from the seed, not an empty form.
  const assessmentSeedRef = useRef<Record<string, unknown> | null>(null);
  // Ready only after a confirmed read (200 or 404). A failed read or a reply
  // to an older request never marks the panel ready (review round 4).
  const assessmentLoadedRef = useRef(false);
  const complianceLoadedRef = useRef(false);
  const assessmentRequestRef = useRef(0);
  const complianceRequestRef = useRef(0);
  // RA-8359: a failed read is shown as an error with Try again, never as an
  // empty form that looks like "no assessment yet".
  const [assessmentLoadFailed, setAssessmentLoadFailed] = useState(false);
  const [complianceLoadFailed, setComplianceLoadFailed] = useState(false);
  const [complianceRetrying, setComplianceRetrying] = useState(false);
  const assessmentLoadFailedRef = useRef(false);
  const complianceLoadFailedRef = useRef(false);
  const markAssessmentFailed = (failed: boolean) => {
    assessmentLoadFailedRef.current = failed;
    setAssessmentLoadFailed(failed);
  };
  const markComplianceFailed = (failed: boolean) => {
    complianceLoadFailedRef.current = failed;
    setComplianceLoadFailed(failed);
  };

  // ── Load assessment for a claim type ──────────────────────────────────────

  const loadAssessment = useCallback(
    async (type: NIRClaimType) => {
      const meta = CLAIM_TYPES.find((c) => c.type === type);
      if (!meta) return;
      const request = ++assessmentRequestRef.current;
      const isCurrent = () => request === assessmentRequestRef.current;
      assessmentLoadedRef.current = false;
      markAssessmentFailed(false);
      setLoading(true);
      try {
        // RA-8330 round 7: readIfCurrent re-checks after the body is read too.
        const res = await readIfCurrent(
          () => fetch(`/api/inspections/${inspectionId}/${meta.route}`),
          isCurrent,
        );
        if (!res) return;
        if (res.ok) {
          const record = res.record as Record<string, unknown> | null;
          loadedLabRef.current = labValuesOf(record);
          if (record && type !== "CONTENTS") {
            formDataRef.current = record;
            setFormData(record);
            if (type === "WATER") {
              const c = waterChoice(record);
              lastWaterChoice.current = c ? `${c.category}/${c.class}` : null;
            }
            // Extract gate fields from record
            const g: Record<string, boolean> = {};
            for (const [k, v] of Object.entries(record)) {
              if (k.startsWith("gate") && typeof v === "boolean") g[k] = v;
            }
            setGates(g);
          }
          if (type === "CONTENTS" && Array.isArray(record?.items)) {
            setContentItems(record.items);
          }
          assessmentLoadedRef.current = true;
        } else if (res.status === 404) {
          // No record yet; start from the Quick Fill seed, if any
          loadedLabRef.current = labValuesOf(null);
          formDataRef.current = { ...(assessmentSeedRef.current ?? {}) };
          setFormData({ ...(assessmentSeedRef.current ?? {}) });
          setGates({});
          if (type === "CONTENTS") setContentItems([]);
          assessmentLoadedRef.current = true;
        } else {
          // Any other status: the saved record is unknown, so stay not ready.
          markAssessmentFailed(true);
        }
      } catch {
        // Network error: saved record unknown, stay not ready.
        if (isCurrent()) markAssessmentFailed(true);
      } finally {
        if (isCurrent()) setLoading(false);
      }
    },
    [inspectionId],
  );

  // ── Load Australian Compliance ─────────────────────────────────────────────

  const loadCompliance = useCallback(async () => {
    const request = ++complianceRequestRef.current;
    try {
      const res = await readIfCurrent(
        () => fetch(`/api/inspections/${inspectionId}/australian-compliance`),
        () => request === complianceRequestRef.current,
      );
      if (!res) return;
      if (res.ok) {
        const record = res.record as Record<string, unknown> | null;
        if (record) {
          complianceDataRef.current = record;
          setComplianceData(record);
        }
        complianceLoadedRef.current = true;
        markComplianceFailed(false);
      } else if (res.status === 404) {
        complianceLoadedRef.current = true;
        markComplianceFailed(false);
      } else {
        // Saved record unknown: stay not ready.
        markComplianceFailed(true);
      }
    } catch {
      // Saved record unknown: stay not ready.
      if (request === complianceRequestRef.current) markComplianceFailed(true);
    }
  }, [inspectionId]);

  // RA-8359: Try again (and Save Draft) re-run only the reads that failed.
  const retryFailedLoads = useCallback(async () => {
    const reads: Promise<void>[] = [];
    const type = selectedTypeRef.current;
    if (assessmentLoadFailedRef.current && type) reads.push(loadAssessment(type));
    if (complianceLoadFailedRef.current) {
      setComplianceRetrying(true);
      reads.push(loadCompliance().finally(() => setComplianceRetrying(false)));
    }
    await Promise.all(reads);
    return assessmentLoadedRef.current && complianceLoadedRef.current;
  }, [loadAssessment, loadCompliance]);

  useEffect(() => {
    const type = lockedClaimType ?? initialClaimType;
    if (type) {
      setSelectedType(type);
      loadAssessment(type);
    } else {
      assessmentLoadedRef.current = true;
    }
    complianceLoadedRef.current = false;
    loadCompliance();
  }, [lockedClaimType, initialClaimType, loadAssessment, loadCompliance]);

  useEffect(() => {
    if (assessmentSeed && Object.keys(assessmentSeed).length > 0) {
      assessmentSeedRef.current = assessmentSeed;
      setFormData((prev) => ({ ...prev, ...assessmentSeed }));
      if (lockedClaimType === "WATER" || selectedType === "WATER") {
        const c = waterChoice(assessmentSeed);
        const key = c ? `${c.category}/${c.class}` : null;
        if (key !== lastWaterChoice.current) {
          lastWaterChoice.current = key;
          onWaterClassificationSaved?.(c);
        }
      }
    }
  }, [assessmentSeed, lockedClaimType, selectedType, onWaterClassificationSaved]);

  useEffect(() => {
    if (complianceSeed && Object.keys(complianceSeed).length > 0) {
      setComplianceData((prev) => ({ ...prev, ...complianceSeed }));
    }
  }, [complianceSeed]);

  const handleTypeSelect = (type: NIRClaimType) => {
    // Changing the type empties the form, so only its author may (RA-7968).
    if (lockedClaimType || assessmentIsSomeoneElses) return;
    setSelectedType(type);
    setFormData({});
    assessmentEditedBy.current = null;
    setGates({});
    // A seed belongs to the claim type it was made for.
    assessmentSeedRef.current = null;
    loadAssessment(type);
    onClaimTypeChange?.(type);
  };

  const handleFieldChange = (k: string, v: unknown) => {
    assessmentEditedBy.current ??= beginCapture();
    setFormData((prev) => ({ ...prev, [k]: v }));
  };

  // ── Save assessment ─────────────────────────────────────────────────────────

  const persistAssessment = async (options?: { silent?: boolean }) => {
    const type = selectedTypeRef.current;
    if (!type || type === "CONTENTS") return;
    const meta = CLAIM_TYPES.find((c) => c.type === type);
    if (!meta) return;
    // RA-8359: never write over a saved record this panel has not read.
    if (!assessmentLoadedRef.current) {
      throw new Error("Claim assessment has not loaded; nothing was saved");
    }
    if (type === "MOULD" && reportConfirmInFlightRef.current) {
      const message =
        "Report facts are still being saved. Wait a moment, then save again.";
      if (options?.silent) throw new Error(message);
      toast.error(message);
      return;
    }
    setSaving(true);
    const sent = formDataRef.current;
    try {
      const res = await sendAs(assessmentEditedBy.current ?? beginCapture())(
        `/api/inspections/${inspectionId}/${meta.route}`,
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(
            type === "MOULD"
              ? {
                  ...sent,
                  expectedLab: loadedLabRef.current,
                }
              : sent,
          ),
        },
      );
      if (res.ok) {
        if (formDataRef.current === sent) assessmentEditedBy.current = null;
        const record = await res.json();
        if (type === "MOULD") loadedLabRef.current = labValuesOf(record);
        const g: Record<string, boolean> = {};
        for (const [k, v] of Object.entries(record)) {
          if (k.startsWith("gate") && typeof v === "boolean") g[k] = v;
        }
        setGates(g);
        if (record.asbestosWarning) setAsbestosWarning(record.asbestosWarning);
        if (type === "WATER") {
          const c = waterChoice(record);
          const key = c ? `${c.category}/${c.class}` : null;
          if (key !== lastWaterChoice.current) {
            lastWaterChoice.current = key;
            onWaterClassificationSaved?.(c);
          }
        }
        if (!options?.silent) toast.success("Assessment saved");
      } else {
        const err = await res.json().catch(() => ({}));
        const message = apiErrorMessage(err) ?? "Failed to save";
        if (options?.silent) throw new Error(message);
        toast.error(message);
      }
    } catch (error) {
      if (options?.silent) {
        throw error instanceof Error ? error : new Error("Network error");
      }
      toast.error(
        error instanceof CaptureAccountChangedError ? error.message : "Network error",
      );
    } finally {
      setSaving(false);
    }
  };

  const persistCompliance = async (options?: { silent?: boolean }) => {
    // RA-8359: never write over a saved record this panel has not read.
    if (!complianceLoadedRef.current) {
      throw new Error("Australian Compliance has not loaded; nothing was saved");
    }
    setSavingCompliance(true);
    const sent = complianceDataRef.current;
    try {
      const res = await sendAs(complianceEditedBy.current ?? beginCapture())(
        `/api/inspections/${inspectionId}/australian-compliance`,
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(sent),
        },
      );
      if (res.ok) {
        if (complianceDataRef.current === sent) complianceEditedBy.current = null;
        const record = await res.json();
        if (record.asbestosWarning) setAsbestosWarning(record.asbestosWarning);
        if (!options?.silent) toast.success("Compliance record saved");
      } else {
        const err = await res.json().catch(() => ({}));
        const message = apiErrorMessage(err) ?? "Failed to save compliance";
        if (options?.silent) throw new Error(message);
        toast.error(message);
      }
    } catch (error) {
      if (options?.silent) {
        throw error instanceof Error ? error : new Error("Network error");
      }
      toast.error(
        error instanceof CaptureAccountChangedError ? error.message : "Network error",
      );
    } finally {
      setSavingCompliance(false);
    }
  };

  const persistFnsRef = useRef({ persistAssessment, persistCompliance });
  useEffect(() => {
    persistFnsRef.current = { persistAssessment, persistCompliance };
  });

  useImperativeHandle(
    ref,
    () => ({
      persistAssessment: () => persistFnsRef.current.persistAssessment({ silent: true }),
      persistCompliance: () => persistFnsRef.current.persistCompliance({ silent: true }),
      isReady: () => assessmentLoadedRef.current && complianceLoadedRef.current,
      loadFailed: () =>
        assessmentLoadFailedRef.current || complianceLoadFailedRef.current,
      reload: () => retryFailedLoads(),
      persist: async () => {
        if (!(assessmentLoadedRef.current && complianceLoadedRef.current)) {
          throw new Error(
            assessmentLoadFailedRef.current || complianceLoadFailedRef.current
              ? "Claim assessment could not be loaded"
              : "Claim assessment is still loading",
          );
        }
        await persistFnsRef.current.persistAssessment({ silent: true });
        await persistFnsRef.current.persistCompliance({ silent: true });
      },
      applyQuickFillSeed: (seed) => {
        const locked = (editedBy: CaptureOwner | null) => editedBy !== null && !isSameSignIn(editedBy);
        if (seed.assessment && !locked(assessmentEditedBy.current)) {
          assessmentEditedBy.current ??= beginCapture();
          assessmentSeedRef.current = seed.assessment;
          setFormData((prev) => ({ ...prev, ...seed.assessment }));
          if (selectedTypeRef.current === "WATER") {
            const c = waterChoice(seed.assessment);
            const key = c ? `${c.category}/${c.class}` : null;
            if (key !== lastWaterChoice.current) {
              lastWaterChoice.current = key;
              onWaterClassificationSaved?.(c);
            }
          }
        }
        if (seed.compliance && !locked(complianceEditedBy.current)) {
          complianceEditedBy.current ??= beginCapture();
          setComplianceData((prev) => ({ ...prev, ...seed.compliance }));
        }
      },
    }),
    [onWaterClassificationSaved, retryFailedLoads],
  );

  // ── Add contents item ───────────────────────────────────────────────────────

  const handleAddContentItem = async (
    item: PackOutItemInput,
  ): Promise<boolean> => {
    setSaving(true);
    try {
      const res = await fetch(
        `/api/inspections/${inspectionId}/contents-pack-out`,
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(item),
        },
      );
      if (res.ok) {
        const created = await res.json();
        setContentItems((prev) => [...prev, created]);
        toast.success("Item added");
        return true;
      }
      toast.error("Failed to add item");
      return false;
    } catch {
      toast.error("Network error");
      return false;
    } finally {
      setSaving(false);
    }
  };

  // ── Contents item photos (RA-8537) ──────────────────────────────────────────

  const handleContentItemPhoto = async (
    itemId: string,
    field: "beforePhotoUrl" | "afterPhotoUrl",
    url: string | null,
  ): Promise<boolean> => {
    try {
      const res = await fetch(
        `/api/inspections/${inspectionId}/contents-pack-out/${encodeURIComponent(itemId)}`,
        {
          method: "PATCH",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ [field]: url }),
        },
      );
      if (!res.ok) {
        toast.error(
          res.status === 403
            ? "Only the job owner or a manager can change contents items"
            : res.status === 404
              ? "This item is no longer on the job"
              : "Could not save the photo on this item",
        );
        return false;
      }
      const updated = await res.json();
      setContentItems((prev) =>
        prev.map((item) => (item.id === itemId ? updated : item)),
      );
      toast.success(url ? "Photo added to item" : "Photo removed");
      return true;
    } catch {
      toast.error("Network error");
      return false;
    }
  };

  // ── Gate labels ────────────────────────────────────────────────────────────

  const GATE_LABELS: Record<string, string> = {
    gateClassificationComplete: "Classification",
    gateLossSourceComplete: "Loss Source",
    gatePhotosAttached: "≥3 Photos",
    gateStructuralCleared: "Structural Safe",
    gateElectricalCleared: "Electrical OK",
    gateMoistureSourceFixed: "Moisture Source Fixed",
    gateContainmentSufficient: "Containment OK",
  };

  const currentMeta = CLAIM_TYPES.find((c) => c.type === selectedType);

  // ── Render ─────────────────────────────────────────────────────────────────

  return (
    <div
      className="space-y-5 w-full"
      data-testid="nir-claim-assessment-panel"
    >
      {/* Claim type selector — hidden when locked to upstream picker */}
      {!lockedClaimType && (
        <div>
          <p className="text-xs font-semibold text-neutral-600 dark:text-slate-400 uppercase tracking-wide mb-2">
            Claim Type
          </p>
          <div
            className="flex flex-wrap gap-2"
            data-testid="nir-claim-type-chips"
          >
            {CLAIM_TYPES.map((ct) => {
              const Icon = ct.icon;
              const isSelected = selectedType === ct.type;
              const colorCls = isSelected
                ? COLOR_MAP[ct.color]
                : "bg-neutral-100 dark:bg-slate-800 text-neutral-600 dark:text-slate-400 hover:bg-neutral-200 dark:hover:bg-slate-700";
              return (
                <button
                  key={ct.type}
                  type="button"
                  onClick={() => handleTypeSelect(ct.type)}
                  disabled={assessmentIsSomeoneElses}
                  className={cn(
                    "flex items-center gap-1.5 px-3 py-1.5 rounded-full text-xs font-medium transition-all disabled:opacity-50",
                    colorCls,
                    isSelected && "ring-2",
                  )}
                >
                  <Icon size={13} />
                  {ct.label}
                </button>
              );
            })}
          </div>
        </div>
      )}
      {lockedClaimType && currentMeta && (
        <div
          className="flex items-center gap-2 text-sm text-neutral-600 dark:text-slate-300"
          data-testid="nir-claim-type-locked"
        >
          <currentMeta.icon
            size={15}
            className={`text-${currentMeta.color}-500`}
          />
          <span>
            Claim type locked: <strong>{currentMeta.label}</strong>
          </span>
        </div>
      )}

      {/* Gate status badges (only when there are gates) */}
      {Object.keys(gates).length > 0 && (
        <div className="flex flex-wrap gap-2">
          {Object.entries(gates).map(([k, v]) => (
            <GateBadge key={k} ok={v} label={GATE_LABELS[k] ?? k} />
          ))}
        </div>
      )}

      {/* Assessment form */}
      {selectedType && (
        <div className="rounded-xl border border-neutral-200 dark:border-slate-700 overflow-hidden">
          <div
            className={cn(
              "px-4 py-3 flex items-center gap-2",
              `bg-${currentMeta?.color}-50 dark:bg-${currentMeta?.color}-900/10`,
            )}
          >
            {currentMeta && (
              <currentMeta.icon
                size={15}
                className={`text-${currentMeta.color}-500`}
              />
            )}
            <span className="text-sm font-semibold text-neutral-700 dark:text-slate-200">
              {currentMeta?.label} Assessment
            </span>
            {loading && (
              <Loader2
                size={13}
                className="animate-spin text-neutral-600 dark:text-neutral-400 ml-auto"
              />
            )}
          </div>

          <div className="px-4 divide-y divide-neutral-100 dark:divide-slate-800 pb-2">
            {loading ? (
              <div className="py-8 flex items-center justify-center">
                <Loader2 size={20} className="animate-spin text-neutral-700 dark:text-neutral-300" />
              </div>
            ) : assessmentLoadFailed ? (
              <LoadFailedNotice
                testId="nir-claim-assessment-load-error"
                what={`the saved ${currentMeta?.label ?? "claim"} assessment`}
                onRetry={() => void retryFailedLoads()}
              />
            ) : (
              <DraftAuthorLock locked={assessmentIsSomeoneElses}>
                {selectedType === "WATER" && (
                  <WaterForm data={formData} onChange={handleFieldChange} />
                )}
                {selectedType === "FIRE" && (
                  <FireSmokeForm data={formData} onChange={handleFieldChange} />
                )}
                {selectedType === "ODOUR" && (
                  <FireSmokeForm
                    data={formData}
                    onChange={handleFieldChange}
                    odourOnly
                  />
                )}
                {selectedType === "MOULD" && (
                  <>
                    <MouldForm data={formData} onChange={handleFieldChange} />
                    <ThirdPartyReportReader
                      inspectionId={inspectionId}
                      onBusyChange={(busy) => {
                        reportConfirmInFlightRef.current = busy;
                      }}
                      onApplied={(applied, storedLab) => {
                        if (!storedLab) {
                          for (const [field, value] of Object.entries(applied)) {
                            handleFieldChange(
                              field,
                              field === "samplingDate"
                                ? `${value}T00:00:00.000Z`
                                : value,
                            );
                          }
                          return;
                        }
                        const adopted = adoptConfirmedLab(
                          formDataRef.current,
                          loadedLabRef.current,
                          storedLab,
                          Object.keys(applied),
                        );
                        if (adopted.clash) {
                          toast.error(
                            "Another report changed lab values you have edited here. Reload this assessment before saving.",
                          );
                          return;
                        }
                        // The form and the values a Save will name as loaded
                        // change together, in this turn: a Save that runs
                        // before React renders sends the confirmed values.
                        formDataRef.current = adopted.form;
                        loadedLabRef.current = adopted.baseline;
                        setFormData(adopted.form);
                      }}
                    />
                  </>
                )}
                {selectedType === "STORM" && (
                  <StormForm data={formData} onChange={handleFieldChange} />
                )}
                {selectedType === "CONTENTS" && (
                  <div className="py-3 space-y-3">
                    {contentItems.length > 0 ? (
                      <div className="space-y-1.5">
                        {contentItems.map((item, i) => (
                          <div
                            key={(item.id as string) || i}
                            className="px-3 py-2 rounded-lg bg-neutral-50 dark:bg-slate-800/60 text-sm space-y-2"
                          >
                            <div className="flex items-center justify-between">
                              <div>
                                <span className="font-medium text-neutral-700 dark:text-slate-200">
                                  {item.itemDescription as string}
                                </span>
                                {(item.make != null || item.model != null) && (
                                  <span className="ml-2 text-xs text-neutral-600 dark:text-neutral-400">
                                    {[item.make, item.model]
                                      .filter((v) => v != null && v !== "")
                                      .join(" ")}
                                  </span>
                                )}
                                {item.conditionPostLoss != null && (
                                  <span className="ml-2 text-xs text-neutral-600 dark:text-neutral-400">
                                    after loss:{" "}
                                    {CONDITION_GRADE_LABELS[
                                      item.conditionPostLoss as ConditionGrade
                                    ] ?? String(item.conditionPostLoss)}
                                  </span>
                                )}
                              </div>
                              <div className="flex items-center gap-3 text-xs text-neutral-500">
                                {item.packOutDecision != null && (
                                  <span
                                    className={cn(
                                      "px-2 py-0.5 rounded-full font-medium",
                                      item.packOutDecision === "TOTAL_LOSS"
                                        ? "bg-destructive-subtle text-destructive-subtle-foreground"
                                        : item.packOutDecision === "PACK_OUT"
                                          ? "bg-warning-subtle text-warning-subtle-foreground"
                                          : "bg-success-subtle text-success-subtle-foreground",
                                    )}
                                  >
                                    {dispositionLabel(item.packOutDecision)}
                                  </span>
                                )}
                                {item.replacementValueAud != null && (
                                  <span>
                                    $
                                    {Number(
                                      item.replacementValueAud,
                                    ).toLocaleString("en-AU")}
                                  </span>
                                )}
                              </div>
                            </div>
                            {typeof item.id === "string" && (
                              <div className="flex flex-wrap gap-4">
                                {(["before", "after"] as const).map((stage) => {
                                  const field =
                                    stage === "before"
                                      ? "beforePhotoUrl"
                                      : "afterPhotoUrl";
                                  const current = item[field];
                                  return (
                                    <ContentsItemPhoto
                                      key={stage}
                                      inspectionId={inspectionId}
                                      stage={stage}
                                      itemDescription={String(
                                        item.itemDescription ?? "",
                                      )}
                                      url={
                                        typeof current === "string" && current
                                          ? current
                                          : null
                                      }
                                      onChange={(url) =>
                                        handleContentItemPhoto(
                                          item.id as string,
                                          field,
                                          url,
                                        )
                                      }
                                    />
                                  );
                                })}
                              </div>
                            )}
                          </div>
                        ))}
                      </div>
                    ) : (
                      <p className="text-sm text-neutral-600 dark:text-neutral-400 text-center py-4">
                        No contents items yet.
                      </p>
                    )}
                    <ContentsNewItemForm
                      inspectionId={inspectionId}
                      onAdd={handleAddContentItem}
                    />
                  </div>
                )}
                {selectedType === "BIOHAZARD" && (
                  <BiohazardForm data={formData} onChange={handleFieldChange} />
                )}
                {selectedType === "CARPET" && (
                  <CarpetForm data={formData} onChange={handleFieldChange} />
                )}
                {selectedType === "HVAC" && (
                  <HVACForm data={formData} onChange={handleFieldChange} />
                )}
                {selectedType === "ASBESTOS" && (
                  <AsbestosForm data={formData} onChange={handleFieldChange} />
                )}
              </DraftAuthorLock>
            )}
          </div>

        </div>
      )}

      {!selectedType && (
        <div className="flex items-center gap-2 p-4 rounded-xl bg-neutral-50 dark:bg-slate-800/60 text-sm text-neutral-600 dark:text-neutral-400">
          <Info size={15} />
          Select a claim type above to enter the assessment data.
        </div>
      )}

      {/* Australian Compliance (always visible) */}
      {complianceLoadFailed ? (
        <div className="rounded-xl border border-neutral-200 dark:border-slate-700 px-4">
          <LoadFailedNotice
            testId="nir-compliance-load-error"
            what="the saved Australian Compliance record"
            retrying={complianceRetrying}
            onRetry={() => void retryFailedLoads()}
          />
        </div>
      ) : (
        <DraftAuthorLock locked={complianceIsSomeoneElses}>
        <AustralianComplianceForm
          data={complianceData}
          onChange={(k, v) => {
            complianceEditedBy.current ??= beginCapture();
            setComplianceData((p) => ({ ...p, [k]: v }));
          }}
          asbestosWarning={asbestosWarning}
        />
        </DraftAuthorLock>
      )}
    </div>
  );
});

export default NIRClaimAssessmentPanel;
