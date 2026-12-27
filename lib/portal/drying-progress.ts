/**
 * Homeowner drying progress (client portal).
 *
 * Turns the job's moisture readings into a day-by-day series per room, in
 * plain English, for the homeowner's token-gated portal. It never carries a raw
 * moisture value (the portal shows state, not numbers; see the RA-8476 updates
 * feed and app/portal/__tests__/consumer-language-source.test.ts): each day is
 * "how many of the room's readings were at the dry standard". Uses the one owner of
 * drying goals (lib/iicrc-dry-standards.ts): the reference reading for the
 * material when there is one, otherwise the guide value. Customer surface:
 * no standard names, no reading notes, no meter details, no technician data.
 */

import { prisma } from "@/lib/prisma";
import {
  isProgressReading,
  surfaceKey,
  pickReferenceReadings,
  readingGoalStatus,
} from "@/lib/iicrc-dry-standards";
import { withPointScales } from "@/lib/moisture/latest-monitoring-readings";
import { isMoistureContentUnit } from "@/lib/moisture/units";

/** Bounded: a long job with daily readings stays far below this. */
export const MAX_PORTAL_DRYING_READINGS = 2000;

export interface PortalDryingReadingInput {
  location: string | null;
  roomName: string | null;
  surfaceType: string | null;
  moistureLevel: number | null;
  unit: string | null;
  isBaseline: boolean | null;
  invalidatedAt: Date | string | null;
  recordedAt: Date | string;
}

export interface PortalDryingPoint {
  /** YYYY-MM-DD (UTC calendar day of the readings). */
  date: string;
  /** Materials measured that day whose latest reading was at the dry standard. */
  atGoal: number;
  /** Materials measured that day. */
  total: number;
  /** Whole-number percentage at the dry standard that day. */
  pct: number;
}

export interface PortalDryingRoom {
  room: string;
  days: PortalDryingPoint[];
  /** Materials whose latest reading is at or below its drying goal. */
  atGoal: number;
  total: number;
  status: "dry" | "drying";
  /** e.g. "Bedroom 1: drying, 2 of 3 readings at the dry standard" */
  summary: string;
}

function dayKey(at: Date | string): string {
  const d = at instanceof Date ? at : new Date(at);
  return d.toISOString().slice(0, 10);
}

function label(material: string): string {
  const t = material.trim();
  return t ? t.charAt(0).toUpperCase() + t.slice(1) : "Material";
}

/** Pure: build per-room progress from readings. Exported for tests. */
export function buildPortalDryingProgress(
  readings: ReadonlyArray<PortalDryingReadingInput>,
): PortalDryingRoom[] {
  const references = pickReferenceReadings(
    readings.map((r) => ({
      surfaceType: r.surfaceType,
      moistureLevel: r.moistureLevel,
      isBaseline: r.isBaseline,
      unit: r.unit,
      invalidatedAt: r.invalidatedAt,
      recordedAt: r.recordedAt,
    })),
  );

  const progress = readings
    // Humidity and temperature say nothing about how wet a material is.
    .filter((r) => isProgressReading(r) && isMoistureContentUnit(r.unit))
    .filter((r) => typeof r.moistureLevel === "number" && Number.isFinite(r.moistureLevel))
    .slice()
    .sort((a, b) => new Date(a.recordedAt).getTime() - new Date(b.recordedAt).getTime());

  const byRoom = new Map<string, PortalDryingReadingInput[]>();
  for (const r of progress) {
    const room = (r.roomName ?? r.location ?? "").trim() || "Unnamed area";
    const list = byRoom.get(room) ?? [];
    list.push(r);
    byRoom.set(room, list);
  }

  const atStandard = (r: PortalDryingReadingInput) =>
    readingGoalStatus(
      { surfaceType: r.surfaceType ?? "", moistureLevel: r.moistureLevel as number, unit: r.unit },
      references,
    ).status === "dry";

  const rooms: PortalDryingRoom[] = [];
  for (const [room, list] of byRoom) {
    // Sorted ascending, so the last reading per material wins (per day and overall).
    const days = new Map<string, Map<string, PortalDryingReadingInput>>();
    const latest = new Map<string, PortalDryingReadingInput>();
    for (const r of list) {
      const material = label(surfaceKey(r.surfaceType));
      const key = dayKey(r.recordedAt);
      const day = days.get(key) ?? new Map<string, PortalDryingReadingInput>();
      day.set(material, r);
      days.set(key, day);
      latest.set(material, r);
    }

    let atGoal = 0;
    for (const r of latest.values()) if (atStandard(r)) atGoal += 1;
    const total = latest.size;
    const status = atGoal === total ? "dry" : "drying";
    const phrase = status === "dry" ? "at the dry standard" : "drying";
    rooms.push({
      room,
      days: [...days.entries()].map(([date, day]) => {
        const dayTotal = day.size;
        const dayAt = [...day.values()].filter(atStandard).length;
        return {
          date,
          atGoal: dayAt,
          total: dayTotal,
          pct: Math.round((dayAt / dayTotal) * 100),
        };
      }),
      atGoal,
      total,
      status,
      summary: `${room}: ${phrase}, ${atGoal} of ${total} ${total === 1 ? "reading" : "readings"} at the dry standard`,
    });
  }
  return rooms.sort((a, b) => a.room.localeCompare(b.room));
}

/** Load and build the portal drying progress for one inspection. */
export async function loadPortalDryingProgress(
  inspectionId: string,
): Promise<PortalDryingRoom[]> {
  const rows = await prisma.moistureReading.findMany({
    where: { inspectionId, invalidatedAt: null },
    orderBy: { recordedAt: "asc" },
    take: MAX_PORTAL_DRYING_READINGS,
    select: {
      location: true,
      surfaceType: true,
      depth: true,
      sketchRoomId: true,
      moistureLevel: true,
      unit: true,
      isBaseline: true,
      invalidatedAt: true,
      recordedAt: true,
      sketchRoom: { select: { name: true } },
    },
  });
  return buildPortalDryingProgress(
    withPointScales(rows).map((r) => ({
      location: r.location,
      roomName: r.sketchRoom?.name ?? null,
      surfaceType: r.surfaceType,
      moistureLevel: r.moistureLevel,
      unit: r.unit,
      isBaseline: r.isBaseline,
      invalidatedAt: r.invalidatedAt,
      recordedAt: r.recordedAt,
    })),
  );
}
