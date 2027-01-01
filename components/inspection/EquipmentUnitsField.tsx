"use client";

/**
 * Gap sweep 17/12/2026, item 1 — hire units on site, unit by unit, recorded
 * against the open visit. Each placement and removal saves at once; the server
 * owns every rule (lib/site-visits/visit-writes.ts). The office later sees
 * the hire days as suggested invoice lines; nothing is billed from here.
 */
import { useCallback, useEffect, useState } from "react";
import {
  BILLABLE_EQUIPMENT_TYPES,
  EQUIPMENT_TYPE_LABEL,
  isBillableEquipmentType,
  type BillableEquipmentType,
} from "@/lib/billable/equipment-types";

interface UnitRow {
  id: string;
  unitLabel: string;
  equipmentType: string;
  placedAt: string;
  removedAt: string | null;
  placedVisitNumber: number;
  removedVisitNumber: number | null;
}

const fieldLabel = "block text-xs font-medium text-brand-slate dark:text-white/60 mb-1";
const box =
  "w-full min-h-[44px] rounded-xl border border-brand-mist dark:border-white/10 bg-white dark:bg-white/5 px-3 text-sm text-brand-navy dark:text-white";

async function errorMessage(res: Response): Promise<string> {
  const body = (await res.json().catch(() => null)) as { error?: { message?: string } | string } | null;
  const err = body?.error;
  if (err && typeof err === "object" && err.message) return err.message;
  return typeof err === "string" ? err : "Something went wrong";
}

const typeLabel = (t: string) => (isBillableEquipmentType(t) ? EQUIPMENT_TYPE_LABEL[t] : t);

export function EquipmentUnitsField({
  inspectionId,
  visitId,
}: {
  inspectionId: string;
  visitId: string;
}) {
  const [units, setUnits] = useState<UnitRow[]>([]);
  const [label, setLabel] = useState("");
  const [type, setType] = useState<BillableEquipmentType>("AIR_MOVER_CENTRIFUGAL");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(async () => {
    try {
      const res = await fetch(`/api/inspections/${inspectionId}/equipment-units`, { cache: "no-store" });
      if (!res.ok) {
        setError(await errorMessage(res));
        return;
      }
      const body = (await res.json().catch(() => null)) as { data?: unknown } | null;
      setUnits(Array.isArray(body?.data) ? (body.data as UnitRow[]) : []);
    } catch {
      setError("Could not load the equipment list. Check your connection and try again.");
    }
  }, [inspectionId]);

  useEffect(() => {
    void load();
  }, [load]);

  async function place() {
    if (!label.trim()) {
      setError("Enter the unit's label or asset tag");
      return;
    }
    setBusy(true);
    setError(null);
    try {
      const res = await fetch(`/api/inspections/${inspectionId}/visits/${visitId}/equipment`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ unitLabel: label.trim(), equipmentType: type }),
      });
      if (!res.ok) {
        setError(await errorMessage(res));
        return;
      }
      setLabel("");
      await load();
    } catch {
      setError("Could not save. Check your connection and try again.");
    } finally {
      setBusy(false);
    }
  }

  async function remove(unit: UnitRow) {
    setBusy(true);
    setError(null);
    try {
      const res = await fetch(`/api/inspections/${inspectionId}/visits/${visitId}/equipment/${unit.id}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ removed: true }),
      });
      if (!res.ok) {
        setError(await errorMessage(res));
        return;
      }
      await load();
    } catch {
      setError("Could not save. Check your connection and try again.");
    } finally {
      setBusy(false);
    }
  }

  const onSite = units.filter((u) => !u.removedAt);

  return (
    <fieldset aria-describedby={error ? "equipment-units-error" : undefined}>
      <legend className={fieldLabel}>Hire units on site</legend>
      {onSite.length === 0 ? (
        <p className="text-sm text-brand-slate dark:text-white/60 mb-2">No units recorded on site.</p>
      ) : (
        <ul className="space-y-2 mb-3">
          {onSite.map((u) => (
            <li key={u.id} className="flex items-center justify-between gap-2 rounded-xl border border-brand-mist dark:border-white/10 px-3 py-2 text-sm">
              <span>
                <span className="font-medium">{u.unitLabel}</span> · {typeLabel(u.equipmentType)} · placed at visit {u.placedVisitNumber}
              </span>
              <button
                type="button"
                disabled={busy}
                onClick={() => void remove(u)}
                className="min-h-[44px] rounded-xl border border-brand-mist dark:border-white/10 px-3 text-sm disabled:opacity-60"
                aria-label={`Remove unit ${u.unitLabel} from site`}
              >
                Removed
              </button>
            </li>
          ))}
        </ul>
      )}
      <div className="grid grid-cols-1 sm:grid-cols-[1fr_1fr_auto] gap-2">
        <div>
          <label htmlFor="equipment-unit-label" className={fieldLabel}>Unit label or asset tag</label>
          <input
            id="equipment-unit-label"
            className={box}
            maxLength={40}
            value={label}
            onChange={(e) => setLabel(e.target.value)}
          />
        </div>
        <div>
          <label htmlFor="equipment-unit-type" className={fieldLabel}>Type</label>
          <select
            id="equipment-unit-type"
            className={box}
            value={type}
            onChange={(e) => {
              if (isBillableEquipmentType(e.target.value)) setType(e.target.value);
            }}
          >
            {BILLABLE_EQUIPMENT_TYPES.map((t) => (
              <option key={t} value={t}>
                {EQUIPMENT_TYPE_LABEL[t]}
              </option>
            ))}
          </select>
        </div>
        <button
          type="button"
          disabled={busy}
          onClick={() => void place()}
          className="self-end min-h-[44px] rounded-xl bg-brand-navy text-white px-4 text-sm font-semibold disabled:opacity-60"
        >
          Place unit
        </button>
      </div>
      {error && (
        <p id="equipment-units-error" role="alert" className="mt-2 text-sm text-red-700 dark:text-red-300">
          {error}
        </p>
      )}
    </fieldset>
  );
}
