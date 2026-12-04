/**
 * Slice 1 PR-A: has the technician typed a room into the affected-area form
 * that is not yet in the job's list of rooms?
 *
 * The draft save sends only the rooms already added, so a room left in the
 * form was lost without a word (2026-12-04 mock job). Save Draft, Review and
 * Submit call this one rule before they send anything.
 *
 * "Typed" cannot mean "the form has values": it starts with a room type, a
 * 2.7 m ceiling and a water source, and refills the room name after every Add.
 * So the form is compared with the baseline it last set itself: its initial
 * values, the reset after Add or Cancel, or the room loaded by Edit.
 */

export interface AffectedAreaFormValues {
  roomType: string;
  roomName: string;
  length: number;
  width: number;
  height: number;
  /** Derived from length and width by an effect; never compared. */
  affectedSquareFootage?: number;
  materials: string[];
  waterSource: string;
  timeSinceLoss: number | null;
  originalDescription: string | null;
  /**
   * Edit only: "Replace the recorded affected area with length x width". Not
   * part of the form's values but a choice the technician makes about the
   * room, so leaving it unapplied is unsaved work too. Absent means false.
   */
  recalculateArea?: boolean;
}

/** The fields a technician sets. affectedSquareFootage is derived, so absent. */
export const COMPARED_AREA_FIELDS = [
  "roomType",
  "roomName",
  "length",
  "width",
  "height",
  "materials",
  "waterSource",
  "timeSinceLoss",
  "originalDescription",
  "recalculateArea",
] as const;

type ComparedField = (typeof COMPARED_AREA_FIELDS)[number];

function sameField(
  field: ComparedField,
  current: AffectedAreaFormValues,
  baseline: AffectedAreaFormValues,
): boolean {
  switch (field) {
    case "roomName":
      return current.roomName.trim() === baseline.roomName.trim();
    case "materials": {
      // A set: ticking Carpet then Tiles equals ticking Tiles then Carpet.
      const a = [...new Set(current.materials)].sort();
      const b = [...new Set(baseline.materials)].sort();
      return a.length === b.length && a.every((value, index) => value === b[index]);
    }
    case "originalDescription":
      return (current.originalDescription ?? "") === (baseline.originalDescription ?? "");
    case "recalculateArea":
      return Boolean(current.recalculateArea) === Boolean(baseline.recalculateArea);
    default:
      return Object.is(current[field], baseline[field]);
  }
}

/**
 * True when any field the technician sets differs from the baseline the form
 * last set. Pure: no React, no clock.
 */
export function affectedAreaFormChanged(
  current: AffectedAreaFormValues,
  baseline: AffectedAreaFormValues,
): boolean {
  return COMPARED_AREA_FIELDS.some((field) => !sameField(field, current, baseline));
}
