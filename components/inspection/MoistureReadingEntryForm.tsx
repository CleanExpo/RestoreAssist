"use client";

import { useState } from "react";
import {
  Bluetooth,
  BluetoothConnected,
  BluetoothSearching,
  Droplets,
  Loader2,
  X,
  CheckCircle2,
  AlertTriangle,
  Info,
} from "lucide-react";
import { cn } from "@/lib/utils";
import {
  MOISTURE_GUIDE_HINT,
  MOISTURE_GUIDE_LABEL,
  MOISTURE_GUIDE_VALUES,
  METER_TYPES,
  getDryStandard,
  getMoistureStatus,
  STATUS_COLORS,
} from "@/lib/iicrc-dry-standards";
import {
  useBluetoothMeter,
  isEnvironmentalReading,
  isMoistureReading,
} from "@/hooks/use-bluetooth-meter";
import { queueWrite } from "@/lib/nir-sync-queue";
import { CaptureAccountChangedError, sendAs } from "@/lib/offline/account-boundary";
import { useCaptureOwner } from "@/lib/offline/use-capture-owner";
import { DraftAuthorLock } from "@/components/offline/DraftAuthorLock";
import { apiErrorMessage } from "@/lib/api-error-message";

type MoistureReadingSuccess = {
  id: string;
  location: string;
  surfaceType: string;
  moistureLevel: number;
  /** RA-9240: null for a moisture reading; otherwise what the number measures. */
  unit: string | null;
  depth: string;
  notes: string | null;
  photoUrl: string | null;
  recordedAt: string;
  sketchRoomId?: string | null;
};

export type MoistureFormSketchRoom = {
  id: string;
  name: string;
};

interface MoistureReadingEntryFormProps {
  inspectionId: string;
  onSuccess: (reading: MoistureReadingSuccess) => void;
  onCancel?: () => void;
  className?: string;
  /** Drawn rooms on this job. Empty / omitted keeps free-text location. */
  sketchRooms?: MoistureFormSketchRoom[];
}

const DEPTH_OPTIONS = ["Surface", "Subsurface"];
const NOT_ON_PLAN = "__not_on_plan__";

/** RA-9240: the meters on this form that do not measure moisture. */
const METER_UNITS: Readonly<Record<string, "RH" | "CELSIUS">> = {
  hygrometer: "RH",
  infrared: "CELSIUS",
};

/** One reading as it was taken. The parts change together or not at all. */
type TakenReading = {
  value: string;
  unit: "RH" | "CELSIUS" | null;
  /** RA-1611: "ble" when a paired meter filled the value in. */
  source: "manual" | "ble";
};
const emptyReading = (meterType: string): TakenReading => ({
  value: "",
  unit: METER_UNITS[meterType] ?? null,
  source: "manual",
});

const LEVEL_LABELS = {
  RH: "Relative Humidity (%)",
  CELSIUS: "Temperature (°C)",
} as const;

export function MoistureReadingEntryForm({
  inspectionId,
  onSuccess,
  onCancel,
  className,
  sketchRooms = [],
}: MoistureReadingEntryFormProps) {
  const [location, setLocation] = useState("");
  const [roomChoice, setRoomChoice] = useState("");
  const [material, setMaterial] = useState("timber");
  const [meterType, setMeterType] = useState("pin");
  const [depth, setDepth] = useState("Surface");
  // RA-9240: value, unit and source in one state, so a number typed or read for
  // one meter can never be saved as another meter's reading.
  const [taken, setTaken] = useState<TakenReading>(() => emptyReading("pin"));
  const { value: moistureLevel, unit, source } = taken;
  const [notes, setNotes] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const [queuedLocally, setQueuedLocally] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [isBaseline, setIsBaseline] = useState(false);
  const [isMonitoringPoint, setIsMonitoringPoint] = useState(false);
  const ble = useBluetoothMeter("testo-605");

  const { captureOwner, someoneElses, onEdit, release } = useCaptureOwner(moistureLevel !== "");

  const std = getDryStandard(material);
  const level = parseFloat(moistureLevel);
  const hasLevel = !isNaN(level) && moistureLevel !== "";
  const status = hasLevel && !unit ? getMoistureStatus(level, material) : null;
  const statusColors = status ? STATUS_COLORS[status] : null;

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setError(null);
    setQueuedLocally(false);

    if (!hasLevel) {
      setError("Moisture level is required");
      return;
    }
    if (level < 0 || level > 100) {
      setError("Moisture level must be between 0 and 100");
      return;
    }

    const chosenRoom =
      roomChoice && roomChoice !== NOT_ON_PLAN
        ? sketchRooms.find((room) => room.id === roomChoice)
        : undefined;
    const resolvedLocation = chosenRoom ? chosenRoom.name : location.trim();
    const sketchRoomId = chosenRoom?.id ?? null;

    if (!resolvedLocation) {
      setError("Location is required");
      return;
    }

    setSubmitting(true);

    const payload = {
      location: resolvedLocation,
      sketchRoomId,
      surfaceType: material,
      moistureLevel: level,
      ...(unit && { unit }),
      depth,
      notes: notes.trim() || null,
      source,
      isBaseline,
      isMonitoringPoint,
    };
    const endpoint = `/api/inspections/${inspectionId}/moisture`;
    const mutationId =
      globalThis.crypto?.randomUUID?.() ??
      `nir-${Date.now()}-${Math.random().toString(36).slice(2, 9)}`;

    const finishSuccess = (reading: MoistureReadingSuccess) => {
      onSuccess(reading);
      release();
      setLocation("");
      setRoomChoice("");
      setTaken(emptyReading(meterType));
      setNotes("");
      setIsBaseline(false);
      setIsMonitoringPoint(false);
    };

    const localReading = (id: string) => ({
      id,
      location: payload.location,
      surfaceType: payload.surfaceType,
      moistureLevel: payload.moistureLevel,
      unit: unit as string | null,
      depth: payload.depth,
      notes: payload.notes,
      photoUrl: null as string | null,
      recordedAt: new Date().toISOString(),
    });

    // RA-7602 — same fallback as QuickMoistureEntry / RA-7568: the RA-1124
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
      });
      setQueuedLocally(true);
      finishSuccess(localReading(mutationId));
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

      if (!res.ok) {
        const data = await res.json().catch(() => ({}));
        throw new Error(
          apiErrorMessage(data) ?? "Failed to save reading",
        );
      }

      const data = (await res.json().catch(() => ({}))) as {
        moistureReading?: Partial<MoistureReadingSuccess>;
      } & Partial<MoistureReadingSuccess>;
      const record = data.moistureReading ?? data;
      finishSuccess({
        ...localReading(record.id ?? mutationId),
        location: record.location ?? payload.location,
        surfaceType: record.surfaceType ?? payload.surfaceType,
        moistureLevel: record.moistureLevel ?? payload.moistureLevel,
        unit: record.unit ?? unit,
        depth: record.depth ?? payload.depth,
        notes: record.notes ?? payload.notes,
        photoUrl: record.photoUrl ?? null,
        recordedAt: record.recordedAt ?? new Date().toISOString(),
      });
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to save reading");
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <form method="post" onSubmit={handleSubmit} className={cn("space-y-4", className)}>
      {/* Header */}
      <div className="flex items-center justify-between">
        <div className="flex items-center gap-2">
          <Droplets size={18} className="text-brand-harbour-500" />
          <h3 className="font-semibold text-slate-900 dark:text-white text-sm">
            Add Moisture Reading
          </h3>
        </div>
        {onCancel && (
          <button
            type="button"
            onClick={onCancel}
            disabled={someoneElses}
            className="p-1 disabled:opacity-50 hover:bg-slate-100 dark:hover:bg-slate-700 rounded text-slate-600 dark:text-slate-400"
          >
            <X size={16} />
          </button>
        )}
      </div>

      <DraftAuthorLock locked={someoneElses} onEdit={onEdit} className="space-y-4">
      {/* Location */}
      <div>
        <label
          htmlFor="moisture-location"
          className="block text-xs font-medium text-slate-700 dark:text-slate-300 mb-1"
        >
          Location <span className="text-destructive">*</span>
        </label>
        {sketchRooms.length > 0 ? (
          <>
            <select
              id="moisture-location"
              value={roomChoice}
              onChange={(e) => {
                const next = e.target.value;
                setRoomChoice(next);
                if (next === NOT_ON_PLAN) {
                  setLocation("");
                } else {
                  const room = sketchRooms.find((r) => r.id === next);
                  setLocation(room?.name ?? "");
                }
              }}
              className="w-full px-3 py-2 text-sm rounded-lg border border-slate-300 dark:border-slate-600 bg-white dark:bg-slate-800 text-slate-900 dark:text-white focus:outline-none focus:border-brand-harbour-500 focus:ring-1 focus:ring-brand-harbour-500/30"
            >
              <option value="">Select a room</option>
              {sketchRooms.map((room) => (
                <option key={room.id} value={room.id}>
                  {room.name}
                </option>
              ))}
              <option value={NOT_ON_PLAN}>Room not on the plan</option>
            </select>
            {roomChoice === NOT_ON_PLAN && (
              <input
                id="moisture-location-free-text"
                type="text"
                value={location}
                onChange={(e) => setLocation(e.target.value)}
                placeholder="Describe the location"
                aria-label="Room not on the plan"
                className="mt-2 w-full px-3 py-2 text-sm rounded-lg border border-slate-300 dark:border-slate-600 bg-white dark:bg-slate-800 text-slate-900 dark:text-white placeholder:text-slate-600 dark:placeholder:text-slate-500 focus:outline-none focus:border-brand-harbour-500 focus:ring-1 focus:ring-brand-harbour-500/30"
              />
            )}
          </>
        ) : (
          <input
            id="moisture-location"
            type="text"
            value={location}
            onChange={(e) => setLocation(e.target.value)}
            placeholder="e.g. Living Room North Wall"
            className="w-full px-3 py-2 text-sm rounded-lg border border-slate-300 dark:border-slate-600 bg-white dark:bg-slate-800 text-slate-900 dark:text-white placeholder:text-slate-600 dark:placeholder:text-slate-500 focus:outline-none focus:border-brand-harbour-500 focus:ring-1 focus:ring-brand-harbour-500/30"
          />
        )}
      </div>

      {/* Material + Depth row */}
      <div className="grid grid-cols-2 gap-3">
        <div>
          <label
            htmlFor="moisture-material"
            className="block text-xs font-medium text-slate-700 dark:text-slate-300 mb-1"
          >
            Material Type <span className="text-destructive">*</span>
          </label>
          <select
            id="moisture-material"
            value={material}
            onChange={(e) => setMaterial(e.target.value)}
            className="w-full px-3 py-2 text-sm rounded-lg border border-slate-300 dark:border-slate-600 bg-white dark:bg-slate-800 text-slate-900 dark:text-white focus:outline-none focus:border-brand-harbour-500"
          >
            {MOISTURE_GUIDE_VALUES.map((s) => (
              <option key={s.material} value={s.material}>
                {s.label}
              </option>
            ))}
          </select>
        </div>
        <div>
          <label
            htmlFor="moisture-depth"
            className="block text-xs font-medium text-slate-700 dark:text-slate-300 mb-1"
          >
            Depth
          </label>
          <select
            id="moisture-depth"
            value={depth}
            onChange={(e) => setDepth(e.target.value)}
            className="w-full px-3 py-2 text-sm rounded-lg border border-slate-300 dark:border-slate-600 bg-white dark:bg-slate-800 text-slate-900 dark:text-white focus:outline-none focus:border-brand-harbour-500"
          >
            {DEPTH_OPTIONS.map((d) => (
              <option key={d} value={d}>
                {d}
              </option>
            ))}
          </select>
        </div>
      </div>

      {/* Baseline / monitoring (P2 claim integrity) */}
      <div className="flex flex-col gap-2 rounded-lg border border-slate-200 dark:border-slate-700 p-3 bg-slate-50/80 dark:bg-slate-900/40">
        <p className="text-xs font-medium text-slate-700 dark:text-slate-300">
          Reading role
        </p>
        <label className="flex items-start gap-2 text-sm text-slate-700 dark:text-slate-300 cursor-pointer">
          <input
            type="checkbox"
            checked={isBaseline}
            onChange={(e) => setIsBaseline(e.target.checked)}
            className="mt-0.5 rounded border-slate-300"
          />
          <span>
            Reference reading (unaffected like material in this building) — becomes the drying goal for this material
          </span>
        </label>
        <label className="flex items-start gap-2 text-sm text-slate-700 dark:text-slate-300 cursor-pointer">
          <input
            type="checkbox"
            checked={isMonitoringPoint}
            onChange={(e) => setIsMonitoringPoint(e.target.checked)}
            className="mt-0.5 rounded border-slate-300"
          />
          <span>Fixed monitoring point (track this location across visits)</span>
        </label>
      </div>

      {/* Meter type */}
      <div>
        <label
          htmlFor="moisture-meter-type"
          className="block text-xs font-medium text-slate-700 dark:text-slate-300 mb-1"
        >
          Meter Type
        </label>
        <select
          id="moisture-meter-type"
          value={meterType}
          onChange={(e) => {
            setMeterType(e.target.value);
            // The number on screen came from the other meter, so it goes.
            setTaken(emptyReading(e.target.value));
          }}
          className="w-full px-3 py-2 text-sm rounded-lg border border-slate-300 dark:border-slate-600 bg-white dark:bg-slate-800 text-slate-900 dark:text-white focus:outline-none focus:border-brand-harbour-500"
        >
          {METER_TYPES.map((m) => (
            <option key={m.value} value={m.value}>
              {m.label}
            </option>
          ))}
        </select>
      </div>

      {/* Reading value + status */}
      <div>
        <div className="flex items-center justify-between mb-1">
          <label
            htmlFor="moisture-level"
            className="text-xs font-medium text-slate-700 dark:text-slate-300"
          >
            {unit ? LEVEL_LABELS[unit] : "Moisture Reading (%)"} <span className="text-destructive">*</span>
          </label>
          {/* RA-1611: BLE meter connect button */}
          {ble.availability === "available" && (
            <button
              type="button"
              aria-label={
                ble.paired
                  ? "Read from paired meter"
                  : "Connect Bluetooth meter"
              }
              disabled={ble.pairing || ble.reading}
              onClick={async () => {
                if (!ble.paired) {
                  await ble.pair();
                } else {
                  const result = await ble.read();
                  if (result) {
                    if (isEnvironmentalReading(result)) {
                      setTaken({
                        value: result.relativeHumidityPercent.toFixed(1),
                        unit: "RH",
                        source: "ble",
                      });
                    } else if (isMoistureReading(result)) {
                      setTaken({
                        value: result.moistureContentPercent.toFixed(1),
                        unit: null,
                        source: "ble",
                      });
                    }
                  }
                }
              }}
              className={cn(
                "inline-flex items-center gap-1.5 px-2 py-1 rounded text-xs font-medium transition-colors",
                ble.paired
                  ? "bg-brand-harbour-50 text-brand-harbour-700 border border-brand-harbour-300 hover:bg-brand-harbour-100 dark:bg-brand-harbour-900/30 dark:text-brand-harbour-300 dark:border-brand-harbour-700"
                  : "bg-slate-100 text-slate-600 border border-slate-300 hover:bg-slate-200 dark:bg-slate-800 dark:text-slate-300 dark:border-slate-600",
              )}
            >
              {ble.pairing || ble.reading ? (
                <Loader2 size={12} className="animate-spin" />
              ) : ble.paired ? (
                <BluetoothConnected size={12} />
              ) : (
                <BluetoothSearching size={12} />
              )}
              {ble.pairing
                ? "Pairing…"
                : ble.reading
                  ? "Reading…"
                  : ble.paired
                    ? "Read from meter"
                    : "Connect meter"}
            </button>
          )}
        </div>
        {/* BLE source indicator */}
        {source === "ble" && (
          <div className="flex items-center gap-1 mb-1 text-xs text-brand-harbour-700 dark:text-brand-harbour-400">
            <Bluetooth size={11} />
            <span>Value from paired meter — confirm before saving</span>
          </div>
        )}
        <div className="flex items-center gap-2">
          <input
            id="moisture-level"
            type="number"
            min={0}
            max={100}
            step={0.1}
            value={moistureLevel}
            onChange={(e) => {
              const value = e.target.value;
              // An edited meter value keeps what it measures; a cleared one
              // starts again as the chosen meter's.
              setTaken((t) =>
                value === "" ? emptyReading(meterType) : { ...t, value, source: "manual" },
              );
            }}
            placeholder="0.0"
            className={cn(
              "flex-1 px-3 py-2 text-sm rounded-lg border bg-white dark:bg-slate-800 text-slate-900 dark:text-white focus:outline-none focus:ring-1",
              source === "ble"
                ? "border-brand-harbour-400 focus:border-brand-harbour-500 focus:ring-brand-harbour-500/30"
                : "border-slate-300 dark:border-slate-600 focus:border-brand-harbour-500 focus:ring-brand-harbour-500/30",
            )}
          />
          {/* Live status badge */}
          {status && statusColors && (
            <span
              className={cn(
                "flex-shrink-0 flex items-center gap-1 px-3 py-2 rounded-lg text-xs font-semibold border",
                statusColors.bg,
                statusColors.text,
                statusColors.border,
              )}
            >
              {status === "dry" ? (
                <CheckCircle2 size={12} />
              ) : (
                <AlertTriangle size={12} />
              )}
              {status === "dry"
                ? "Dry"
                : status === "drying"
                  ? "Drying"
                  : "Wet"}
            </span>
          )}
        </div>
      </div>

      {/* Guide values: shown only as a starting hint (RA-8508) */}
      <div className="flex items-start gap-2 p-3 bg-info-subtle rounded-lg text-xs text-info-subtle-foreground">
        <Info size={13} className="flex-shrink-0 mt-0.5" />
        <div>
          <span className="font-semibold">
            {MOISTURE_GUIDE_LABEL} for {std.label}:{" "}
          </span>
          ≤{std.dryThreshold}% = Dry · ≤{std.wetThreshold}% = Drying · &gt;
          {std.wetThreshold}% = Wet
          {std.notes && (
            <span className="block text-blue-600 dark:text-blue-500 mt-0.5">
              {std.notes}
            </span>
          )}
          <span className="block mt-0.5">{MOISTURE_GUIDE_HINT}</span>
        </div>
      </div>

      {/* Notes */}
      <div>
        <label
          htmlFor="moisture-notes"
          className="block text-xs font-medium text-slate-700 dark:text-slate-300 mb-1"
        >
          Notes (optional)
        </label>
        <textarea
          id="moisture-notes"
          value={notes}
          onChange={(e) => setNotes(e.target.value)}
          placeholder="Additional observations…"
          rows={2}
          className="w-full px-3 py-2 text-sm rounded-lg border border-slate-300 dark:border-slate-600 bg-white dark:bg-slate-800 text-slate-900 dark:text-white placeholder:text-slate-600 dark:placeholder:text-slate-500 focus:outline-none focus:border-brand-harbour-500 resize-none"
        />
      </div>

      </DraftAuthorLock>

      {queuedLocally && (
        <p
          role="status"
          className="text-xs text-green-700 dark:text-green-400 flex items-center gap-1"
        >
          <CheckCircle2 size={12} />
          Saved on this device — will sync
        </p>
      )}
      {/* Error — role="alert" ensures screen readers announce on insertion without focus change */}
      {error && (
        <p
          role="alert"
          className="text-xs text-destructive flex items-center gap-1"
        >
          <AlertTriangle size={12} />
          {error}
        </p>
      )}

      {/* Actions */}
      <div className="flex gap-2 pt-1">
        {onCancel && (
          <button
            type="button"
            onClick={onCancel}
            disabled={someoneElses}
            className="flex-1 disabled:opacity-50 px-4 py-2 text-sm border border-slate-300 dark:border-slate-600 rounded-lg text-slate-700 dark:text-slate-300 hover:bg-slate-50 dark:hover:bg-slate-700 transition-colors"
          >
            Cancel
          </button>
        )}
        <button
          type="submit"
          disabled={submitting}
          className="flex-1 flex items-center justify-center gap-2 px-4 py-2 text-sm bg-gradient-to-r from-brand-harbour-500 to-blue-500 text-white rounded-lg font-medium hover:shadow-lg hover:shadow-brand-harbour-500/30 transition-all disabled:opacity-50"
        >
          {submitting ? (
            <Loader2 size={14} className="animate-spin" />
          ) : (
            <Droplets size={14} />
          )}
          {submitting ? "Saving…" : "Save Reading"}
        </button>
      </div>
    </form>
  );
}
