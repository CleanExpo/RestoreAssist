"use client";

/**
 * RA-440: Large-touch moisture reading entry for field use.
 * Designed for gloved hands, bright outdoor light, one-handed operation.
 * Uses a custom number pad — no tiny keyboard popups in the field.
 */

import { captureMoment, takenAtHeader } from "@/lib/offline/device-clock";
import { useState, useCallback, useRef } from "react";
import { cn } from "@/lib/utils";
import { CheckCircle2, AlertTriangle, XCircle, Delete } from "lucide-react";
import {
  getMoistureStatus,
  getDryStandard,
  MOISTURE_GUIDE_LABEL,
} from "@/lib/iicrc-dry-standards";
import { queueWrite } from "@/lib/nir-sync-queue";
import { CaptureAccountChangedError, sendAs } from "@/lib/offline/account-boundary";
import { useCaptureOwner } from "@/lib/offline/use-capture-owner";
import { DraftAuthorLock } from "@/components/offline/DraftAuthorLock";
import { apiErrorMessage } from "@/lib/api-error-message";
import {
  FINISHED_JOB_KEPT_ON_SCREEN,
  isFinishedJobRefusal,
} from "@/lib/inspections/finished-job";

interface QuickMoistureEntryProps {
  inspectionId: string;
  onSaved?: (reading: {
    location: string;
    moistureLevel: number;
    material: string;
  }) => void;
}

const COMMON_LOCATIONS = [
  "Wall - bathroom",
  "Wall - bedroom",
  "Wall - hallway",
  "Floor - bathroom",
  "Floor - lounge",
  "Ceiling",
  "Subfloor",
  "Roof cavity",
  "Structural",
];

const MATERIALS = [
  { value: "timber", label: "Timber" },
  { value: "plasterboard", label: "Plasterboard" },
  { value: "concrete", label: "Concrete" },
  { value: "carpet", label: "Carpet" },
  { value: "fibre_cement", label: "FC Sheet" },
];

// The same wall reads differently on each scale, so a reading says which one it
// was taken on. Left unpicked, it is saved as not recorded (RA-8804).
const METER_SCALES = [
  { value: "PERCENT_MC", label: "% MC scale" },
  { value: "WME", label: "WME scale" },
] as const;

// Unselected chip: dark ink on a faint navy wash in the light theme, light ink
// on a faint white wash in the dark theme (RA-8964).
const CHIP_IDLE =
  "bg-brand-navy/5 text-brand-slate hover:bg-brand-navy/10 dark:bg-white/5 dark:text-white/70 dark:hover:bg-white/10";

// STATUS_COLORS.text is tuned for white cards; on the tinted status panel the
// light theme needs the 800 shade to reach AA (RA-8964).
const STATUS_TEXT = {
  dry: "text-emerald-800 dark:text-emerald-400",
  drying: "text-amber-800 dark:text-amber-400",
  wet: "text-red-800 dark:text-red-400",
} as const;

const PAD_KEYS = ["1", "2", "3", "4", "5", "6", "7", "8", "9", ".", "0", "⌫"];

export function QuickMoistureEntry({
  inspectionId,
  onSaved,
}: QuickMoistureEntryProps) {
  const [value, setValue] = useState("");
  const [location, setLocation] = useState("");
  const [material, setMaterial] = useState("plasterboard");
  const [saving, setSaving] = useState(false);
  const [saved, setSaved] = useState(false);
  const savedTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const [lastSaved, setLastSaved] = useState<{
    location: string;
    value: number;
    queued: boolean;
  } | null>(null);
  const [queuedLocally, setQueuedLocally] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [isBaseline, setIsBaseline] = useState(false);
  const [isMonitoringPoint, setIsMonitoringPoint] = useState(false);

  const [scale, setScale] = useState<(typeof METER_SCALES)[number]["value"] | null>(null);

  const { captureOwner, someoneElses, onEdit, release } = useCaptureOwner(value !== "");

  const numericValue = parseFloat(value);
  const isValid =
    !isNaN(numericValue) && numericValue >= 0 && numericValue <= 100;
  const std = getDryStandard(material);
  // The guide is a moisture content, so it says nothing about a WME reading.
  const guided = scale !== "WME";
  const status = isValid && guided ? getMoistureStatus(numericValue, material) : null;

  const handlePad = useCallback(
    (key: string) => {
      if (key === "⌫") {
        setValue((v) => v.slice(0, -1));
        return;
      }
      if (!value) {
        clearTimeout(savedTimer.current);
        setSaved(false);
        setLastSaved(null);
        setQueuedLocally(false);
      }
      // Max 5 chars e.g. "100.0"
      if (value.length >= 5) return;
      // Only one decimal point
      if (key === "." && value.includes(".")) return;
      // Don't allow leading zeros
      if (key !== "." && value === "0") {
        setValue(key);
        return;
      }
      setValue((v) => v + key);
    },
    [value],
  );

  const handleSave = async () => {
    if (!isValid) return;
    const taken = captureMoment();
    clearTimeout(savedTimer.current);
    setSaved(false);
    setLastSaved(null);
    if (!location) {
      setError("Select a location");
      return;
    }
    setError(null);
    setQueuedLocally(false);
    setSaving(true);

    const payload = {
      location,
      surfaceType: material,
      moistureLevel: numericValue,
      depth: "Surface",
      meterType: "pin",
      isBaseline,
      isMonitoringPoint,
      ...(scale ? { unit: scale } : {}),
    };
    const endpoint = `/api/inspections/${inspectionId}/moisture`;
    const mutationId =
      globalThis.crypto?.randomUUID?.() ??
      `nir-${Date.now()}-${Math.random().toString(36).slice(2, 9)}`;

    const flashSuccess = (queued = false) => {
      setSaved(true);
      release();
      setValue("");
      setLastSaved({ location, value: numericValue, queued });
      onSaved?.({ location, moistureLevel: numericValue, material });
      savedTimer.current = setTimeout(() => {
        setSaved(false);
      }, 4000);
    };

    // RA-7568 — same fallback as CapturePhotoFab / RA-6997: the RA-1124
    // IndexedDB queue drains on reconnect. mutationId is the Idempotency-Key
    // on both the live POST and the queued replay so a lost response cannot
    // double-insert (moisture route wraps withIdempotency, RA-1266).
    // RA-7968: the duplicate check on a replay is timed from the first send.
    let firstSentAt: string | undefined;
    const capturedBy = captureOwner();
    const queueForLater = async () => {
      await queueWrite({
        id: mutationId,
        type: "moisture-reading",
        endpoint,
        method: "POST",
        payload,
        inspectionId,
        firstSentAt,
        capturedBy,
        taken,
      });
      setQueuedLocally(true);
      flashSuccess(true);
    };

    try {
      if (typeof navigator !== "undefined" && !navigator.onLine) {
        await queueForLater();
        return;
      }

      let res: Response;
      firstSentAt = new Date().toISOString();
      try {
        res = await sendAs(capturedBy)(endpoint, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "Idempotency-Key": mutationId,
            "X-RestoreAssist-Mutation-Id": mutationId,
            ...takenAtHeader(taken),
          },
          body: JSON.stringify(payload),
        });
      } catch (err) {
        if (err instanceof CaptureAccountChangedError) {
          // Nothing was sent. File it under the person who took the reading.
          firstSentAt = undefined;
          await queueForLater();
          return;
        }
        if (err instanceof TypeError) {
          await queueForLater();
          return;
        }
        throw err;
      }

      if (res.status >= 500) {
        await queueForLater();
        return;
      }

      if (res.status === 401) {
        setError(
          "Your session has expired. Keep this screen open, sign in again in another tab, then tap Save Reading.",
        );
        return;
      }
      if (res.status === 403) {
        setError(
          "You don't have access to add readings to this job. Ask the job owner or a manager to check your access.",
        );
        return;
      }
      const refusal = res.ok ? null : await res.json().catch(() => null);
      if (isFinishedJobRefusal(res.status, refusal)) {
        setError(apiErrorMessage(refusal) ?? FINISHED_JOB_KEPT_ON_SCREEN);
        return;
      }
      if (!res.ok) throw new Error("Failed to save");
      await res.json().catch(() => ({}));
      flashSuccess();
    } catch (err) {
      if (err instanceof CaptureAccountChangedError) {
        setError(err.message);
        return;
      }
      setError("Save failed. Check the value and tap Save Reading to try again.");
    } finally {
      setSaving(false);
    }
  };

  return (
    <div className="flex flex-col gap-4">
      {/* Value display */}
      <div
        className={cn(
          "rounded-2xl p-4 flex items-end justify-between transition-colors",
          !status && "bg-brand-navy/5 dark:bg-white/5",
          status === "dry" && "bg-green-100 dark:bg-green-900/30",
          status === "drying" && "bg-amber-100 dark:bg-amber-900/30",
          status === "wet" && "bg-red-100 dark:bg-red-900/30",
        )}
      >
        <div>
          <p className="text-xs text-brand-slate dark:text-white/60 mb-1">Moisture reading</p>
          <p className="text-5xl font-bold tabular-nums text-brand-navy dark:text-white tracking-tight">
            {value || "—"}
            {value && <span className="text-2xl text-brand-slate dark:text-white/70 ml-1">%</span>}
          </p>
        </div>
        {status && (
          <div
            className={cn(
              "flex items-center gap-1.5 text-sm font-medium",
              STATUS_TEXT[status],
            )}
          >
            {status === "dry" && <CheckCircle2 className="h-5 w-5" />}
            {status === "drying" && <AlertTriangle className="h-5 w-5" />}
            {status === "wet" && <XCircle className="h-5 w-5" />}
            <span className="capitalize">{status}</span>
          </div>
        )}
      </div>

      <DraftAuthorLock locked={someoneElses} onEdit={onEdit} className="flex flex-col gap-4">
      {/* Material selector */}
      <div className="flex gap-2 overflow-x-auto pb-1 -mx-1 px-1">
        {MATERIALS.map((m) => (
          <button
            key={m.value}
            onClick={() => setMaterial(m.value)}
            className={cn(
              "shrink-0 px-3 py-2 rounded-xl text-sm font-medium transition-colors",
              material === m.value
                ? "bg-brand-navy text-white"
                : CHIP_IDLE,
            )}
          >
            {m.label}
          </button>
        ))}
      </div>

      {/* Location quick-select */}
      <div>
        <p className="text-xs text-brand-slate dark:text-white/60 mb-2">Location</p>
        <div className="flex flex-wrap gap-2">
          {COMMON_LOCATIONS.map((loc) => (
            <button
              key={loc}
              onClick={() => setLocation(loc)}
              className={cn(
                "px-3 py-2 rounded-xl text-sm transition-colors",
                location === loc
                  ? "bg-brand-gold text-black font-medium"
                  : CHIP_IDLE,
              )}
            >
              {loc}
            </button>
          ))}
        </div>
      </div>

      <div className="flex flex-wrap gap-2">
        <button
          type="button"
          // A point being dried can't be its own reference.
          onClick={() => {
            setIsBaseline(!isBaseline);
            setIsMonitoringPoint(false);
          }}
          className={cn(
            "px-3 py-2 rounded-xl text-sm font-medium transition-colors",
            isBaseline
              ? "bg-brand-harbour-600 text-white"
              : CHIP_IDLE,
          )}
        >
          Baseline ref
        </button>
        <button
          type="button"
          onClick={() => {
            setIsMonitoringPoint(!isMonitoringPoint);
            setIsBaseline(false);
          }}
          className={cn(
            "px-3 py-2 rounded-xl text-sm font-medium transition-colors",
            isMonitoringPoint
              ? "bg-brand-harbour-600 text-white"
              : CHIP_IDLE,
          )}
        >
          Monitoring point
        </button>
      </div>

      <div>
        <p className="text-xs text-brand-slate dark:text-white/60 mb-2">
          Meter scale, as shown on the meter
        </p>
        <div className="flex flex-wrap gap-2">
          {METER_SCALES.map((option) => (
            <button
              key={option.value}
              type="button"
              aria-pressed={scale === option.value}
              onClick={() => setScale((now) => (now === option.value ? null : option.value))}
              className={cn(
                "px-3 py-2 rounded-xl text-sm font-medium transition-colors",
                scale === option.value ? "bg-brand-harbour-600 text-white" : CHIP_IDLE,
              )}
            >
              {option.label}
            </button>
          ))}
        </div>
      </div>

      {/* Number pad */}
      <div className="grid grid-cols-3 gap-2">
        {PAD_KEYS.map((key) => (
          <button
            key={key}
            onClick={() => handlePad(key)}
            className={cn(
              "h-16 rounded-2xl text-2xl font-semibold transition-colors active:scale-95",
              key === "⌫"
                ? "bg-brand-navy/10 text-brand-slate dark:bg-white/10 dark:text-white/70 flex items-center justify-center"
                : "bg-brand-navy/5 text-brand-navy hover:bg-brand-navy/10 dark:bg-white/5 dark:text-white dark:hover:bg-white/10",
            )}
          >
            {key === "⌫" ? <Delete className="h-6 w-6" /> : key}
          </button>
        ))}
      </div>

      </DraftAuthorLock>

      {queuedLocally && (
        <p className="text-green-700 dark:text-green-400 text-sm font-medium text-center">
          Saved on this device — will sync
        </p>
      )}
      {error && <p className="text-destructive text-sm text-center">{error}</p>}

      {/* Save button */}
      <button
        onClick={handleSave}
        disabled={!isValid || !location || saving}
        className={cn(
          "h-16 rounded-2xl text-lg font-bold transition-all active:scale-95",
          saved
            ? "bg-green-600 text-white"
            : isValid && location
              ? "bg-brand-navy text-white hover:bg-brand-navy/80"
              : "bg-brand-navy/5 text-brand-slate dark:bg-white/5 dark:text-white/50 cursor-not-allowed",
        )}
      >
        {saved ? "Saved" : saving ? "Saving…" : "Save Reading"}
      </button>

      {lastSaved && (
        <p className="text-sm text-center text-green-700 dark:text-green-400">
          Saved: {lastSaved.location} {lastSaved.value}%
          {lastSaved.queued && " (on this device, will send when you have signal)"}
        </p>
      )}

      {/* Target range hint */}
      {std && guided && (
        <p className="text-center text-xs text-brand-slate dark:text-white/50">
          Guide for {MATERIALS.find((m) => m.value === material)?.label}: ≤
          {std.dryThreshold}%{" · "}{MOISTURE_GUIDE_LABEL}. Use a reference
          reading from unaffected like material where you have one.
        </p>
      )}
    </div>
  );
}
