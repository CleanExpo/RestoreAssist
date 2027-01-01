/**
 * "Redraw as rooms" (founder ruling 17/12/2026: phone scan plus redraw).
 *
 * Every source becomes OUR OWN vector sketch: a building outline becomes the
 * external-wall polygon, a phone scan becomes rooms, a homeowner's plan is
 * read into rooms. The source image stays only as a hidden reference. Pure
 * helpers here; the editor wires them to the Fabric canvas.
 *
 * Rooms keep the editor's existing contract (`data.type === "room"`, stable
 * `data.id` = the SketchRoom fabricObjectId), so the normal save syncs them to
 * SketchRoom and partitionStaleRooms() still detaches, never deletes, a room
 * that evidence links to. The building outline is deliberately NOT a room: a
 * footprint is not a room and must never carry a floor area into a scope.
 */

import type { MetrePoint } from "@/lib/property/outline/geometry";

export type RedrawSource =
  | { kind: "outline"; providerName: string; attribution: string }
  | { kind: "phone_scan" }
  | { kind: "homeowner_plan" };

export const OUTLINE_OBJECT_ID = "property-outline";
export const REDRAW_LABEL_OBJECT_ID = "redraw-sources-label";

/** Canvas-space polygon for the outline, centred, at the floor's real scale. */
export function outlineToCanvasPoints(
  outlineMetres: MetrePoint[],
  pxPerMetre: number,
  canvasWidth: number,
  canvasHeight: number,
): { x: number; y: number }[] {
  if (outlineMetres.length < 3 || !(pxPerMetre > 0)) return [];
  // Metres: y points north. Canvas: y points down, so flip.
  const pts = outlineMetres.map((p) => ({ x: p.x * pxPerMetre, y: -p.y * pxPerMetre }));
  const minX = Math.min(...pts.map((p) => p.x));
  const maxX = Math.max(...pts.map((p) => p.x));
  const minY = Math.min(...pts.map((p) => p.y));
  const maxY = Math.max(...pts.map((p) => p.y));
  const dx = canvasWidth / 2 - (minX + maxX) / 2;
  const dy = canvasHeight / 2 - (minY + maxY) / 2;
  return pts.map((p) => ({
    x: Math.round((p.x + dx) * 10) / 10,
    y: Math.round((p.y + dy) * 10) / 10,
  }));
}

/** The Fabric data for the outline: one stable id, never a room. */
export function outlineObjectData(label: string, attribution: string) {
  return {
    id: OUTLINE_OBJECT_ID,
    type: "building_outline" as const,
    label,
    attribution,
    provenance: "underlay_reference" as const,
    captureAdapter: "property_outline" as const,
  };
}

const SOURCE_TEXT: Record<RedrawSource["kind"], string> = {
  outline: "building outline",
  phone_scan: "phone scan",
  homeowner_plan: "homeowner's plan",
};

/** Merge a new source into the list, one entry per kind (outline keeps its provider). */
export function addRedrawSource(
  existing: RedrawSource[],
  next: RedrawSource,
): RedrawSource[] {
  return [...existing.filter((s) => s.kind !== next.kind), next];
}

/**
 * The line printed on the plan, e.g.
 * "Redrawn by RestoreAssist from: building outline (OpenStreetMap), phone scan.
 *  © OpenStreetMap contributors"
 * Attribution is required by ODbL / CC BY wherever the plan is shown.
 */
export function redrawLabelText(sources: RedrawSource[]): string {
  if (sources.length === 0) return "";
  const order: RedrawSource["kind"][] = ["outline", "phone_scan", "homeowner_plan"];
  const sorted = [...sources].sort((a, b) => order.indexOf(a.kind) - order.indexOf(b.kind));
  const parts = sorted.map((s) =>
    s.kind === "outline" ? `${SOURCE_TEXT.outline} (${s.providerName})` : SOURCE_TEXT[s.kind],
  );
  const credits = sorted
    .filter((s): s is Extract<RedrawSource, { kind: "outline" }> => s.kind === "outline")
    .map((s) => s.attribution);
  return [`Redrawn by RestoreAssist from: ${parts.join(", ")}.`, ...credits].join(" ");
}

/** Read back the sources recorded on a canvas label object, tolerating junk. */
export function readRedrawSources(data: unknown): RedrawSource[] {
  const list = (data as { sources?: unknown } | null)?.sources;
  if (!Array.isArray(list)) return [];
  return list.filter((s): s is RedrawSource => {
    const k = (s as { kind?: unknown })?.kind;
    if (k === "phone_scan" || k === "homeowner_plan") return true;
    return (
      k === "outline" &&
      typeof (s as { providerName?: unknown }).providerName === "string" &&
      typeof (s as { attribution?: unknown }).attribution === "string"
    );
  });
}

/** After a redraw the reference image is kept but hidden. */
export const HIDDEN_REFERENCE_OPACITY = 0;

export const OUTLINE_PROVIDER_NAMES: Record<string, string> = {
  osm: "OpenStreetMap",
  linz: "LINZ",
  geoscape: "Geoscape",
};
