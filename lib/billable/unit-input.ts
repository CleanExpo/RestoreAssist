/**
 * Parsing for placing a hire unit on a job. Refused, never coerced: an
 * unknown field or an equipment type the price list does not cover is a 400.
 */
import {
  isBillableEquipmentType,
  type BillableEquipmentType,
} from "./equipment-types";

export const MAX_UNIT_LABEL_LENGTH = 40;

export type UnitPlacement = { unitLabel: string; equipmentType: BillableEquipmentType };

export function parseUnitPlacement(
  raw: unknown,
): { ok: true; data: UnitPlacement } | { ok: false; error: string } {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return { ok: false, error: "Send the unit's label and equipment type" };
  }
  const body = raw as Record<string, unknown>;
  const extra = Object.keys(body).find((k) => k !== "unitLabel" && k !== "equipmentType");
  if (extra) return { ok: false, error: `Unknown field: ${extra}` };
  const label = typeof body.unitLabel === "string" ? body.unitLabel.trim() : "";
  if (!label) return { ok: false, error: "Enter the unit's label or asset tag" };
  if (label.length > MAX_UNIT_LABEL_LENGTH) {
    return { ok: false, error: `A unit label can be at most ${MAX_UNIT_LABEL_LENGTH} characters` };
  }
  if (!isBillableEquipmentType(body.equipmentType)) {
    return { ok: false, error: "Choose an equipment type from the list" };
  }
  return { ok: true, data: { unitLabel: label, equipmentType: body.equipmentType } };
}
