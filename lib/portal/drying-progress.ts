/**
 * Homeowner drying progress (client portal).
 *
 * Turns the job's moisture readings into a day-by-day series per room, in
 * plain English, for the homeowner's token-gated portal. It never carries a raw
 * moisture value (the portal shows state, not numbers; see the RA-8476 updates
 * feed and app/portal/__tests__/consumer-language-source.test.ts): each day is
 * "how many of the room's points were at the dry standard". Every point is
 * judged as the sign-off judges it (lib/moisture/judged-readings.ts), so the
 * client is never told a room is dry before the job says so. Customer surface:
 * no standard names, no reading notes, no meter details, no technician data.
 */

import type { Prisma } from "@prisma/client";
import { prisma } from "@/lib/prisma";
import { DEFAULT_TIME_ZONE, resolveTimeZone } from "@/lib/calendar/zoned-time";
import { judgeReadings, type JudgedReading } from "@/lib/moisture/judged-readings";
import { namesRoom } from "@/lib/moisture/reading-room-join";
import type { MoistureReadingRow } from "@/lib/moisture/latest-monitoring-readings";

/** Bounded: a long job with daily readings stays far below this. */
export const MAX_PORTAL_DRYING_READINGS = 2000;

/** What the client's drying pages, updates and emails need of a reading. */
export const PORTAL_READING_SELECT = {
  id: true,
  location: true,
  surfaceType: true,
  depth: true,
  sketchRoomId: true,
  sketchRoom: { select: { name: true, floorNumber: true } },
  mapX: true,
  mapY: true,
  moistureLevel: true,
  unit: true,
  isBaseline: true,
  invalidatedAt: true,
  recordedAt: true,
} satisfies Prisma.MoistureReadingSelect;

export type PortalDryingReadingInput = MoistureReadingRow & {
  sketchRoom?: { name: string; floorNumber: number } | null;
};

export interface PortalDryingPoint {
  /** YYYY-MM-DD, the calendar day where the business is. */
  date: string;
  /** Points whose newest reading by the end of that day was at the dry standard. */
  atGoal: number;
  /** Points measured by the end of that day. */
  total: number;
  /** Whole-number percentage at the dry standard; null while a point can't be judged. */
  pct: number | null;
}

export interface PortalDryingRoom {
  room: string;
  days: PortalDryingPoint[];
  /**
   * Points whose latest reading is at or below its drying goal, and all points.
   * Null when part of the readings was left out: the count would be wrong.
   */
  atGoal: number | null;
  total: number | null;
  status: "dry" | "drying";
  /** e.g. "Bedroom 1: drying, 2 of 3 readings at the dry standard" */
  summary: string;
}

export interface PortalDryingOptions {
  /** The goals stored for the job (DryingGoalRecord.materialTargets). */
  materialTargets?: unknown;
  /** Older readings were left out, so a wet point may be missing. */
  truncated?: boolean;
  timeZone?: string;
}

type Judged = JudgedReading<PortalDryingReadingInput>;

const tidy = (text: string) => text.trim().toLowerCase();

/**
 * Sorts the points into rooms. Two plan rooms that share a name stay two rooms;
 * a point with no plan room joins the one plan room of its name, if there is
 * only one.
 */
function pointsByRoom(points: Judged[][]) {
  const placed = points.map((point) => {
    // Any reading of the point can place it: a later one may lack the room link.
    const linked = point.find(({ row }) => row.sketchRoomId && row.sketchRoom);
    return {
      point,
      id: linked?.row.sketchRoomId ?? null,
      name: (linked?.row.sketchRoom?.name || point[0].row.location).trim() || "Unnamed area",
      floor: linked?.row.sketchRoom?.floorNumber ?? null,
    };
  });
  const rooms = new Map<
    string,
    { name: string; floor: number | null; onPlan: boolean; points: Judged[][] }
  >();
  for (const { point, id, name, floor } of placed) {
    const linkedIds = new Set(
      placed.filter((p) => p.id && tidy(p.name) === tidy(name)).map((p) => p.id),
    );
    const key = id ?? (linkedIds.size === 1 ? [...linkedIds][0]! : `place:${tidy(name)}`);
    const room = rooms.get(key) ?? { name, floor, onPlan: linkedIds.size > 0, points: [] };
    room.floor ??= floor;
    room.points.push(point);
    rooms.set(key, room);
  }
  return [...rooms.values()];
}

type Room = ReturnType<typeof pointsByRoom>[number];

/**
 * Whether a wet or unjudged point filed under another typed place could be in
 * this room: "Kitchen north wall" for the Kitchen, "Bedroom" for Bedroom 1.
 */
const mayHoldAnothersPoint = (room: Room, rooms: Room[]): boolean =>
  rooms.some(
    (other) =>
      other !== room &&
      !other.onPlan &&
      other.points.some(([newest]) => newest.status !== "dry") &&
      (namesRoom(other.name, room.name) ||
        (namesRoom(room.name, other.name) && /\d/.test(room.name) && !/\d/.test(other.name))),
  );

/** Gives rooms that share a name a floor, then a number, so each reads apart. */
function roomLabels(rooms: Array<{ name: string; floor: number | null }>): string[] {
  const used = new Set<string>();
  return rooms.map(({ name, floor }) => {
    const shared = rooms.filter((r) => tidy(r.name) === tidy(name)).length > 1;
    const base = shared && floor !== null ? `${name} (floor ${floor})` : name;
    let label = base;
    for (let n = 2; used.has(tidy(label)); n++) label = `${base} ${n}`;
    used.add(tidy(label));
    return label;
  });
}

/** Pure: build per-room progress from readings. Exported for tests. */
export function buildPortalDryingProgress(
  readings: ReadonlyArray<PortalDryingReadingInput>,
  options: PortalDryingOptions = {},
): PortalDryingRoom[] {
  const timeZone = options.timeZone ?? DEFAULT_TIME_ZONE;
  const day = new Intl.DateTimeFormat("en-CA", { timeZone });
  const dayOf = ({ row }: Judged) => day.format(new Date(row.recordedAt ?? row.createdAt ?? 0));

  const { truncated = false } = options;
  const rooms = pointsByRoom(judgeReadings(readings, options.materialTargets).points);
  const labels = roomLabels(rooms);

  return rooms
    .map((room, i): PortalDryingRoom => {
      // A missing reading could be the reference the others are judged by.
      // So could a point typed under another name that is really in this room.
      if (truncated || mayHoldAnothersPoint(room, rooms)) {
        return {
          room: labels[i],
          days: [],
          atGoal: null,
          total: null,
          status: "drying",
          summary: `${labels[i]}: still being checked`,
        };
      }
      const dates = [...new Set(room.points.flat().map(dayOf))].sort();
      const days = dates.map((date) => {
        // Each point as it stood that night. A point not read again still counts
        // as it last was, so 100% always means every point is dry.
        const standing = room.points.flatMap((p) => p.find((r) => dayOf(r) <= date) ?? []);
        const atGoal = standing.filter((r) => r.status === "dry").length;
        return {
          date,
          atGoal,
          total: standing.length,
          pct: standing.some((r) => r.status === "unresolved")
            ? null
            : Math.floor((atGoal * 100) / standing.length),
        };
      });

      const newest = room.points.map(([r]) => r);
      const total = newest.length;
      const atGoal = newest.filter((r) => r.status === "dry").length;
      const stillWet = newest.some((r) => r.status === "wet" || r.status === "drying");
      const status = atGoal === total ? "dry" : "drying";
      const phrase =
        status === "dry" ? "at the dry standard" : stillWet ? "drying" : "still being checked";
      return {
        room: labels[i],
        days,
        atGoal,
        total,
        status,
        summary: `${labels[i]}: ${phrase}, ${atGoal} of ${total} ${total === 1 ? "reading" : "readings"} at the dry standard`,
      };
    })
    .sort((a, b) => a.room.localeCompare(b.room));
}

/** Load and build the portal drying progress for one inspection. */
export async function loadPortalDryingProgress(
  inspectionId: string,
): Promise<PortalDryingRoom[]> {
  const [rows, goal, inspection] = await Promise.all([
    prisma.moistureReading.findMany({
      where: { inspectionId, invalidatedAt: null },
      // Newest first, so the bound can only ever drop the oldest readings.
      orderBy: { recordedAt: "desc" },
      take: MAX_PORTAL_DRYING_READINGS + 1,
      select: PORTAL_READING_SELECT,
    }),
    prisma.dryingGoalRecord.findUnique({
      where: { inspectionId },
      select: { materialTargets: true },
    }),
    prisma.inspection.findUnique({
      where: { id: inspectionId },
      select: { user: { select: { organization: { select: { timezone: true } } } } },
    }),
  ]);
  return buildPortalDryingProgress(rows.slice(0, MAX_PORTAL_DRYING_READINGS), {
    materialTargets: goal?.materialTargets,
    truncated: rows.length > MAX_PORTAL_DRYING_READINGS,
    timeZone: resolveTimeZone(inspection?.user?.organization?.timezone),
  });
}
