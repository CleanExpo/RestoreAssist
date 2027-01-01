/**
 * In-memory floor plans for `demo-inspection-001`. Survives for the life of the
 * Node process — enough for tours and local QA without seeding Prisma.
 *
 * Every signed-in user opens the same demo job, so each user has their own
 * plans: what one business draws or uploads is never shown to another.
 */

import { createHash } from "node:crypto";
import { floorRevisionOf } from "@/lib/sketch/floor-revision-server";
import { isDemoInspectionId } from "@/lib/inspections/demo-inspection";

export type DemoStoredSketch = {
  id: string;
  inspectionId: string;
  floorNumber: number;
  floorLabel: string;
  sketchType: string;
  sketchData: unknown;
  renderedPngUrl: string | null;
  backgroundImageUrl: string | null;
  backgroundImageOpacity: number | null;
  backgroundImageScale: number | null;
  backgroundImageOffsetX: number | null;
  backgroundImageOffsetY: number | null;
  moisturePoints: unknown;
  equipmentPoints: unknown;
  country: string | null;
  createdAt: string;
  updatedAt: string;
  annotations: [];
  rooms: [];
};

type UpsertPayload = {
  floorNumber?: number;
  floorLabel?: string;
  sketchType?: string;
  sketchData?: unknown;
  renderedPngUrl?: string | null;
  backgroundImageUrl?: string | null;
  backgroundImageOpacity?: number;
  backgroundImageScale?: number;
  backgroundImageOffsetX?: number;
  backgroundImageOffsetY?: number;
  moisturePoints?: unknown;
  equipmentPoints?: unknown;
  country?: string | null;
};

/** The least recently saved user's plans go first, so memory stays bounded. */
export const MAX_DEMO_USERS = 200;

const floorsByUser = new Map<string, Map<number, DemoStoredSketch>>();

function floorKey(inspectionId: string, floorNumber: number): string {
  return `${inspectionId}:${floorNumber}`;
}

function sketchIdFor(inspectionId: string, floorNumber: number): string {
  return `demo-sketch-${createHash("sha256").update(floorKey(inspectionId, floorNumber)).digest("hex").slice(0, 12)}`;
}

export function listDemoSketches(
  inspectionId: string,
  userId: string,
): DemoStoredSketch[] {
  if (!isDemoInspectionId(inspectionId)) return [];
  const floors = floorsByUser.get(userId);
  if (!floors) return [];
  return [...floors.values()].sort((a, b) => a.floorNumber - b.floorNumber);
}

/** Reset store — unit tests only. */
export function clearDemoSketchStore(): void {
  floorsByUser.clear();
}

export function upsertDemoSketch(
  inspectionId: string,
  userId: string,
  payload: UpsertPayload,
): DemoStoredSketch {
  if (!isDemoInspectionId(inspectionId)) {
    throw new Error("upsertDemoSketch called for non-demo inspection");
  }
  const floorNumber =
    typeof payload.floorNumber === "number" ? payload.floorNumber : 0;
  const floors = floorsByUser.get(userId) ?? new Map<number, DemoStoredSketch>();
  floorsByUser.delete(userId);
  floorsByUser.set(userId, floors);
  if (floorsByUser.size > MAX_DEMO_USERS) {
    const [oldest] = floorsByUser.keys();
    floorsByUser.delete(oldest);
  }
  const now = new Date().toISOString();
  const existing = floors.get(floorNumber);
  const id = existing?.id ?? sketchIdFor(inspectionId, floorNumber);
  const sketch: DemoStoredSketch = {
    id,
    inspectionId,
    floorNumber,
    floorLabel:
      typeof payload.floorLabel === "string" && payload.floorLabel.trim()
        ? payload.floorLabel
        : "Ground Floor",
    sketchType:
      typeof payload.sketchType === "string" ? payload.sketchType : "structural",
    sketchData: payload.sketchData ?? { objects: [] },
    renderedPngUrl: payload.renderedPngUrl ?? null,
    backgroundImageUrl: payload.backgroundImageUrl ?? null,
    backgroundImageOpacity: payload.backgroundImageOpacity ?? null,
    backgroundImageScale: payload.backgroundImageScale ?? null,
    backgroundImageOffsetX: payload.backgroundImageOffsetX ?? null,
    backgroundImageOffsetY: payload.backgroundImageOffsetY ?? null,
    moisturePoints: payload.moisturePoints ?? null,
    equipmentPoints: payload.equipmentPoints ?? null,
    country: payload.country ?? null,
    createdAt: existing?.createdAt ?? now,
    updatedAt: now,
    annotations: [],
    rooms: [],
  };
  floors.set(floorNumber, sketch);
  return sketch;
}

export function demoSketchRevision(sketch: DemoStoredSketch): string | null {
  return floorRevisionOf(sketch.sketchData);
}