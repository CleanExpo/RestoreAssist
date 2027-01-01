import { z } from "zod";
import { S500_FIELD_MAP } from "@/lib/nir-standards-mapping";
import { prisma } from "@/lib/prisma";

/**
 * Margot room walk — the room-level finisher.
 *
 * check_report_gaps answers "does this inspection have ANY reading / photo".
 * One reading in the kitchen passes it for the whole house. This tool asks the
 * question a technician walking the plan with Margot in their ear needs
 * answered: for EACH room on the sketch, what is still missing before the
 * room is done?
 *
 * The same result drives both tiers (founder, 17/12/2026):
 *   - Margot add-on: `nextRoomPrompt` is the line Margot speaks for the next
 *     unfinished room ("Bedroom 1: I still need the flooring type, ...").
 *   - Without the add-on: the same gaps render as an on-screen checklist that
 *     stays red until filled.
 *
 * Read-only. Nothing is written. Every gap row carries the governing clause
 * where the canonical field map has one, and `null` where no clause has been
 * mapped yet (never an invented citation).
 */

export const checkRoomGapsSchema = z.object({
  inspectionId: z.string(),
});

export type CheckRoomGapsArgs = z.infer<typeof checkRoomGapsSchema>;

export type RoomGapField =
  | "moistureReading"
  | "readingUnit"
  | "readingMeter"
  | "flooringMaterial"
  | "roomArea"
  | "waterCategory";

export interface RoomGap {
  field: RoomGapField;
  /**
   * The Finishing Engine bank question this gap answers "no" to
   * (lib/finishing-engine/question-bank.ts). One brain: what Margot asks on
   * site is the same check the finisher runs.
   */
  questionId: string;
  severity: "warn" | "block";
  /** Short phrase Margot can say aloud, e.g. "the flooring type". */
  ask: string;
  clauseRef: string | null;
}

export interface RoomWalkRoom {
  roomId: string;
  name: string;
  floorNumber: number;
  gaps: RoomGap[];
  done: boolean;
}

export interface RoomWalkResult {
  rooms: RoomWalkRoom[];
  roomsDone: number;
  roomsTotal: number;
  /** What Margot says next; null when every room is done or there is no plan. */
  nextPrompt: string | null;
}

/** The slice of a SketchRoom + its readings this check needs. */
export interface RoomWalkInput {
  id: string;
  name: string;
  floorNumber: number;
  areaM2: number | null;
  materialSlug: string | null;
  waterCategory: string | null;
  readings: Array<{
    unit: string | null;
    deviceVendor: string | null;
    deviceModel: string | null;
  }>;
}

/** Each gap field -> the bank question it fails (question bank v0). */
export const ROOM_GAP_QUESTION_IDS: Readonly<Record<RoomGapField, string>> =
  Object.freeze({
    moistureReading: "ROO-01",
    readingUnit: "REC-04",
    readingMeter: "REC-05",
    flooringMaterial: "ROO-02",
    roomArea: "ROO-03",
    waterCategory: "ROO-04",
  });

const MOISTURE_CLAUSE = S500_FIELD_MAP.moistureContent.clauseRef;
const CATEGORY_CLAUSE = S500_FIELD_MAP.waterCategory.clauseRef;

function blank(value: string | null | undefined): boolean {
  return value == null || value.trim().length === 0;
}

/** Pure: the gaps for one room. Exported for tests. */
export function gapsForRoom(room: RoomWalkInput): RoomGap[] {
  const gaps: RoomGap[] = [];

  if (room.readings.length === 0) {
    gaps.push({
      field: "moistureReading",
      questionId: ROOM_GAP_QUESTION_IDS.moistureReading,
      severity: "block",
      ask: "a moisture reading",
      clauseRef: MOISTURE_CLAUSE,
    });
  } else {
    if (room.readings.some((r) => blank(r.unit))) {
      gaps.push({
        field: "readingUnit",
        questionId: ROOM_GAP_QUESTION_IDS.readingUnit,
        severity: "warn",
        ask: "the units on the reading",
        clauseRef: MOISTURE_CLAUSE,
      });
    }
    if (
      room.readings.some((r) => blank(r.deviceVendor) && blank(r.deviceModel))
    ) {
      gaps.push({
        field: "readingMeter",
        questionId: ROOM_GAP_QUESTION_IDS.readingMeter,
        severity: "warn",
        ask: "which meter took the reading",
        clauseRef: null,
      });
    }
  }

  if (blank(room.materialSlug)) {
    gaps.push({
      field: "flooringMaterial",
      questionId: ROOM_GAP_QUESTION_IDS.flooringMaterial,
      severity: "warn",
      ask: "the flooring type",
      clauseRef: null,
    });
  }

  if (room.areaM2 == null || room.areaM2 <= 0) {
    gaps.push({
      field: "roomArea",
      questionId: ROOM_GAP_QUESTION_IDS.roomArea,
      severity: "warn",
      ask: "the affected area measurements",
      clauseRef: null,
    });
  }

  if (blank(room.waterCategory)) {
    gaps.push({
      field: "waterCategory",
      questionId: ROOM_GAP_QUESTION_IDS.waterCategory,
      severity: "block",
      ask: "the water category",
      clauseRef: CATEGORY_CLAUSE,
    });
  }

  return gaps;
}

function joinAsks(asks: string[]): string {
  if (asks.length <= 1) return asks.join("");
  return `${asks.slice(0, -1).join(", ")} and ${asks.at(-1)}`;
}

/** Pure: the line Margot speaks for the first unfinished room. */
export function nextRoomPrompt(rooms: RoomWalkRoom[]): string | null {
  const next = rooms.find((r) => !r.done);
  if (!next) return null;
  return `${next.name}: I still need ${joinAsks(next.gaps.map((g) => g.ask))}.`;
}

/** Pure: build the walk from room inputs, lower floors first, plan order kept. */
export function buildRoomWalk(inputs: RoomWalkInput[]): RoomWalkResult {
  const rooms = [...inputs]
    .sort((a, b) => a.floorNumber - b.floorNumber)
    .map((room) => {
      const gaps = gapsForRoom(room);
      return {
        roomId: room.id,
        name: room.name,
        floorNumber: room.floorNumber,
        gaps,
        done: gaps.length === 0,
      };
    });
  return {
    rooms,
    roomsDone: rooms.filter((r) => r.done).length,
    roomsTotal: rooms.length,
    nextPrompt: nextRoomPrompt(rooms),
  };
}

/** Bounded: a residential plan rarely passes 40 rooms. */
const MAX_ROOMS = 60;
const MAX_READINGS_PER_ROOM = 50;

export async function checkRoomGaps(
  args: CheckRoomGapsArgs,
): Promise<RoomWalkResult> {
  const { inspectionId } = checkRoomGapsSchema.parse(args);

  const rooms = await prisma.sketchRoom.findMany({
    where: {
      sketch: { inspectionId },
      hidden: false,
      detachedAt: null,
    },
    take: MAX_ROOMS,
    orderBy: [{ floorNumber: "asc" }],
    select: {
      id: true,
      name: true,
      floorNumber: true,
      areaM2: true,
      materialSlug: true,
      waterCategory: true,
      jobMoistureReadings: {
        where: { invalidatedAt: null },
        take: MAX_READINGS_PER_ROOM,
        select: { unit: true, deviceVendor: true, deviceModel: true },
      },
    },
  });

  return buildRoomWalk(
    rooms.map((r) => ({
      id: r.id,
      name: r.name,
      floorNumber: r.floorNumber,
      areaM2: r.areaM2,
      materialSlug: r.materialSlug,
      waterCategory: r.waterCategory,
      readings: r.jobMoistureReadings,
    })),
  );
}

export const checkRoomGapsDefinition = {
  name: "check_room_gaps",
  description:
    "Walk the inspection's floor plan room by room and list what each room still needs (moisture reading, its units and meter, flooring type, affected area, water category). Returns nextPrompt: the one question to ask the technician next. No data is written.",
  input_schema: {
    type: "object" as const,
    properties: {
      inspectionId: { type: "string", description: "The inspection ID" },
    },
    required: ["inspectionId"],
  },
};
