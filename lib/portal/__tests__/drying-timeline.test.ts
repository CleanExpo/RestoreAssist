import { describe, it, expect } from "vitest";
import { sanitizeString } from "@/lib/sanitize";
import {
  buildDryingTimeline,
  DRY_COMPLETE_ESTIMATE_LABEL,
  isAreaAtDryingGoal,
} from "../drying-timeline";

const NOW = new Date("2026-07-05T00:00:00Z");
const FIVE_DAYS_AGO = new Date("2026-06-30T00:00:00Z");

describe("buildDryingTimeline", () => {
  it("marks an area on-track when the latest reading tracks the expected target curve", () => {
    const states = buildDryingTimeline({
      areas: [{ id: "area_1", roomZoneId: "Master Bedroom" }],
      readings: [
        {
          location: "Master Bedroom",
          surfaceType: "plasterboard",
          moistureLevel: 40,
          recordedAt: FIVE_DAYS_AGO,
        },
        {
          location: "Master Bedroom",
          surfaceType: "plasterboard",
          moistureLevel: 8, // close to the modelled 5-day target for plasterboard
          recordedAt: NOW,
        },
      ],
      now: NOW,
    });

    expect(states).toHaveLength(1);
    expect(states[0].areaId).toBe("area_1");
    expect(states[0].areaLabel).toBe("Master Bedroom");
    expect(states[0].status).toBe("on-track");
    expect(states[0].estimateLabel).toMatch(/^Estimate: on track/);
  });

  it("flags an area needs-attention when it sits well above the expected target curve", () => {
    const states = buildDryingTimeline({
      areas: [{ id: "area_1", roomZoneId: "Master Bedroom" }],
      readings: [
        {
          location: "Master Bedroom",
          surfaceType: "plasterboard",
          moistureLevel: 40,
          recordedAt: FIVE_DAYS_AGO,
        },
        {
          location: "Master Bedroom",
          surfaceType: "plasterboard",
          moistureLevel: 35, // barely moved after 5 days — well behind schedule
          recordedAt: NOW,
        },
      ],
      now: NOW,
    });

    expect(states[0].status).toBe("needs-attention");
    expect(states[0].estimateLabel).toMatch(/^Estimate: needs attention/);
  });

  it("marks an area on-track and complete once the latest reading is at or below the dry standard", () => {
    const states = buildDryingTimeline({
      areas: [{ id: "area_1", roomZoneId: "Master Bedroom" }],
      readings: [
        {
          location: "Master Bedroom",
          surfaceType: "plasterboard",
          moistureLevel: 40,
          recordedAt: FIVE_DAYS_AGO,
        },
        {
          location: "Master Bedroom",
          surfaceType: "plasterboard",
          moistureLevel: 1.0, // at/below the 1.5% plasterboard dry threshold
          recordedAt: NOW,
        },
      ],
      now: NOW,
    });

    expect(states[0].status).toBe("on-track");
    expect(states[0].estimateLabel).toBe(
      "Estimate: drying complete for this area.",
    );
  });

  it("omits areas with no moisture readings yet", () => {
    const states = buildDryingTimeline({
      areas: [
        { id: "area_1", roomZoneId: "Master Bedroom" },
        { id: "area_2", roomZoneId: "Hallway" },
      ],
      readings: [
        {
          location: "Master Bedroom",
          surfaceType: "timber",
          moistureLevel: 20,
          recordedAt: FIVE_DAYS_AGO,
        },
      ],
      now: NOW,
    });

    expect(states).toHaveLength(1);
    expect(states[0].areaLabel).toBe("Master Bedroom");
  });

  it("judges each material in an area on its own reading, not the most common material's model", () => {
    const states = buildDryingTimeline({
      areas: [{ id: "area_1", roomZoneId: "Kitchen" }],
      readings: [
        {
          location: "Kitchen",
          surfaceType: "concrete",
          moistureLevel: 30,
          recordedAt: FIVE_DAYS_AGO,
        },
        {
          location: "Kitchen",
          surfaceType: "carpet",
          moistureLevel: 30,
          recordedAt: FIVE_DAYS_AGO,
        },
        {
          location: "Kitchen",
          surfaceType: "carpet",
          moistureLevel: 4,
          recordedAt: NOW,
        },
      ],
      now: NOW,
    });

    // Carpet at 4% after 5 days is on its own curve, but the concrete has not
    // moved from 30% — the area is behind and must not read as complete.
    expect(states[0].status).toBe("needs-attention");
    expect(isAreaAtDryingGoal(states[0])).toBe(false);
  });

  // RA-8536: Codex reproduction. Two earlier timber readings of 30% and a
  // latest plasterboard reading of 10%. Timber is the most common material, so
  // the old code compared the plasterboard 10% with the timber goal (19%) and
  // said "drying complete". Plasterboard's own goal is 1.5%; timber has not
  // been re-read below its goal either.
  it("does not show drying complete when the latest reading meets only another material's goal", () => {
    const states = buildDryingTimeline({
      areas: [{ id: "area_1", roomZoneId: "Lounge" }],
      readings: [
        {
          location: "Lounge",
          surfaceType: "timber",
          moistureLevel: 30,
          recordedAt: FIVE_DAYS_AGO,
        },
        {
          location: "Lounge",
          surfaceType: "timber",
          moistureLevel: 30,
          recordedAt: new Date("2026-07-01T00:00:00Z"),
        },
        {
          location: "Lounge",
          surfaceType: "plasterboard",
          moistureLevel: 10,
          recordedAt: NOW,
        },
      ],
      now: NOW,
    });

    expect(states).toHaveLength(1);
    expect(isAreaAtDryingGoal(states[0])).toBe(false);
    expect(states[0].estimateLabel).not.toBe(DRY_COMPLETE_ESTIMATE_LABEL);
  });

  it("shows drying complete only when every material is at its own goal", () => {
    const base = [
      {
        location: "Lounge",
        surfaceType: "timber",
        moistureLevel: 30,
        recordedAt: FIVE_DAYS_AGO,
      },
      {
        location: "Lounge",
        surfaceType: "plasterboard",
        moistureLevel: 20,
        recordedAt: FIVE_DAYS_AGO,
      },
      {
        location: "Lounge",
        surfaceType: "timber",
        moistureLevel: 18, // at/below timber's own 19% goal
        recordedAt: NOW,
      },
    ];

    const plasterboardStillWet = buildDryingTimeline({
      areas: [{ id: "area_1", roomZoneId: "Lounge" }],
      readings: [
        ...base,
        {
          location: "Lounge",
          surfaceType: "plasterboard",
          moistureLevel: 3, // above plasterboard's own 1.5% goal
          recordedAt: NOW,
        },
      ],
      now: NOW,
    });
    expect(isAreaAtDryingGoal(plasterboardStillWet[0])).toBe(false);

    const bothDry = buildDryingTimeline({
      areas: [{ id: "area_1", roomZoneId: "Lounge" }],
      readings: [
        ...base,
        {
          location: "Lounge",
          surfaceType: "plasterboard",
          moistureLevel: 1.2, // at/below plasterboard's own 1.5% goal
          recordedAt: NOW,
        },
      ],
      now: NOW,
    });
    expect(bothDry[0].status).toBe("on-track");
    expect(bothDry[0].estimateLabel).toBe(DRY_COMPLETE_ESTIMATE_LABEL);
  });

  it("defaults to Category 2 / Class 2 when no drying goal target has been set", () => {
    expect(() =>
      buildDryingTimeline({
        areas: [{ id: "area_1", roomZoneId: "Master Bedroom" }],
        readings: [
          {
            location: "Master Bedroom",
            surfaceType: "timber",
            moistureLevel: 30,
            recordedAt: FIVE_DAYS_AGO,
          },
        ],
        targetCategory: null,
        targetClass: null,
        now: NOW,
      }),
    ).not.toThrow();
  });

  it("never exposes raw moisture readings, thresholds, or percentages in the curated output", () => {
    const rawMoistureValues = [37.42, 68.91];
    const states = buildDryingTimeline({
      areas: [
        { id: "area_1", roomZoneId: "Master Bedroom" },
        { id: "area_2", roomZoneId: "Lounge" },
      ],
      readings: [
        {
          location: "Master Bedroom",
          surfaceType: "timber",
          moistureLevel: rawMoistureValues[0],
          recordedAt: FIVE_DAYS_AGO,
        },
        {
          location: "Master Bedroom",
          surfaceType: "timber",
          moistureLevel: 22,
          recordedAt: NOW,
        },
        {
          location: "Lounge",
          surfaceType: "carpet",
          moistureLevel: rawMoistureValues[1],
          recordedAt: FIVE_DAYS_AGO,
        },
        {
          location: "Lounge",
          surfaceType: "carpet",
          moistureLevel: 60,
          recordedAt: NOW,
        },
      ],
      now: NOW,
    });

    for (const state of states) {
      expect(Object.keys(state).sort()).toEqual(
        ["areaId", "areaLabel", "estimateLabel", "status"].sort(),
      );
      expect(["on-track", "needs-attention"]).toContain(state.status);
      expect(state.estimateLabel).not.toMatch(/%/);
    }

    const serialized = JSON.stringify(states);
    for (const raw of rawMoistureValues) {
      expect(serialized).not.toContain(String(raw));
    }
    // Dry-standard threshold constants must not leak either.
    expect(serialized).not.toContain("19"); // timber dryThreshold
    expect(serialized).not.toContain("1.5"); // plasterboard dryThreshold
  });
});

// RA-8508 + RA-8536: each material in a mixed area is judged against its own
// goal, and that goal is the property's reference reading for that material
// (unaffected like material) where one was recorded — not the guide value.
describe("buildDryingTimeline — per-material reference goals (RA-8508 + RA-8536)", () => {
  const ref = (surfaceType: string, moistureLevel: number) => ({
    location: "Hallway (unaffected)",
    surfaceType,
    moistureLevel,
    recordedAt: FIVE_DAYS_AGO,
    isBaseline: true,
    unit: "%MC",
    invalidatedAt: null,
  });
  const progress = (surfaceType: string, moistureLevel: number, recordedAt: Date) => ({
    location: "Kitchen",
    surfaceType,
    moistureLevel,
    recordedAt,
    isBaseline: false,
    unit: "%MC",
    invalidatedAt: null,
  });
  const areas = [{ id: "area_k", roomZoneId: "Kitchen" }];

  it("is not complete while a material is under the guide value but above its own reference reading", () => {
    const states = buildDryingTimeline({
      areas,
      readings: [
        ref("timber", 12),
        ref("plasterboard", 0.8),
        progress("timber", 30, FIVE_DAYS_AGO),
        progress("timber", 15, NOW), // under the 19% guide, above the 12% reference
        progress("plasterboard", 20, FIVE_DAYS_AGO),
        progress("plasterboard", 0.7, NOW), // at its own reference
      ],
      now: NOW,
    });
    expect(states).toHaveLength(1);
    expect(states[0].estimateLabel).not.toBe(DRY_COMPLETE_ESTIMATE_LABEL);
  });

  it("is complete once every material is at its own reference reading", () => {
    const states = buildDryingTimeline({
      areas,
      readings: [
        ref("timber", 12),
        ref("plasterboard", 0.8),
        progress("timber", 30, FIVE_DAYS_AGO),
        progress("timber", 11.5, NOW),
        progress("plasterboard", 20, FIVE_DAYS_AGO),
        progress("plasterboard", 0.7, NOW),
      ],
      now: NOW,
    });
    expect(states[0].status).toBe("on-track");
    expect(states[0].estimateLabel).toBe(DRY_COMPLETE_ESTIMATE_LABEL);
  });

  it("falls back to the guide value only for the material with no reference", () => {
    const states = buildDryingTimeline({
      areas,
      readings: [
        ref("timber", 12), // plasterboard has no reference
        progress("timber", 30, FIVE_DAYS_AGO),
        progress("timber", 11.5, NOW),
        progress("plasterboard", 20, FIVE_DAYS_AGO),
        progress("plasterboard", 1.2, NOW), // at/below the 1.5% guide value
      ],
      now: NOW,
    });
    expect(states[0].estimateLabel).toBe(DRY_COMPLETE_ESTIMATE_LABEL);
  });
});

describe("buildDryingTimeline — permanent monitoring points", () => {
  type Point = NonNullable<Parameters<typeof buildDryingTimeline>[0]["points"]>[number];
  const point = (id: string, over: Partial<Point> = {}): Point => ({ id, room: "Hallway", status: "ACTIVE", ...over });
  const reading = (pointId: string | null, moistureLevel: number, day: number, location = "Hallway · north wall") => ({
    location,
    surfaceType: "plasterboard",
    moistureLevel,
    recordedAt: new Date(Date.UTC(2026, 11, day)),
    isBaseline: false,
    unit: "PERCENT_MC",
    invalidatedAt: null,
    pointId,
  });
  const build = (points: Point[], readings: ReturnType<typeof reading>[], rooms = ["Hallway"]) =>
    buildDryingTimeline({
      areas: rooms.map((roomZoneId, i) => ({ id: `a${i + 1}`, roomZoneId })),
      readings,
      points,
      now: new Date(Date.UTC(2026, 11, 5)),
    });
  const dry = (states: ReturnType<typeof build>) => states.map(isAreaAtDryingGoal);

  it("is not complete while one point is wet, even when another on the same material read dry later", () => {
    const two = [point("wet"), point("dry")];
    expect(dry(build(two, [reading("wet", 24, 2), reading("dry", 1, 3)]))).toEqual([false]);
    expect(dry(build(two, [reading("wet", 24, 2), reading("dry", 1, 3), reading("wet", 1, 4)]))).toEqual([true]);
  });

  it("is waiting, never on track or complete, while a point has no valid reading", () => {
    for (const readings of [[], [reading("dry", 1, 3)]]) {
      const [state] = build([point("unread"), ...(readings.length ? [point("dry")] : [])], readings);
      expect(state.status).toBe("awaiting-reading");
      expect(state.estimateLabel).toBe("Estimate: waiting on a moisture reading in this area.");
    }
    // A point in another known area does not hold this one back.
    expect(dry(build([point("dry"), point("k", { room: "Kitchen" })], [reading("dry", 1, 3)], ["Hallway", "Kitchen"]))).toEqual([true, false]);
  });

  it("leaves out a point whose material was removed, wherever it was", () => {
    const removed = [point("gone", { status: "REMOVED" }), point("lost", { status: "REMOVED", room: "Nowhere" }), point("dry")];
    expect(dry(build(removed, [reading("gone", 24, 2), reading("dry", 1, 3)]))).toEqual([true]);
  });

  describe('"Kitchen & Dining", however it was stored', () => {
    const plain = "Kitchen & Dining";
    const once = sanitizeString(plain, 200);
    const twice = sanitizeString(once, 200); // the form saves back what it loaded
    const areaNames = [plain, once, twice];
    const cases = areaNames.flatMap((area) => [plain, once, " kitchen & dining"].map((room) => [area, room] as const));
    it("is really stored in different forms", () => expect(new Set(areaNames).size).toBe(3));
    it.each(cases)("area %s, point %s: a wet point keeps the area from looking dry", (area, room) => {
      const points = [point("wet", { room })];
      const other = reading(null, 1, 3, area);
      const [state] = build(points, [other, reading("wet", 24, 2)], [area]);
      expect(isAreaAtDryingGoal(state)).toBe(false);
      expect(state.status).toBe("needs-attention"); // matched, not just unplaced
      expect(dry(build(points, [other, reading("wet", 1, 4)], [area]))).toEqual([true]);
    });
  });

  describe("fails safe on a point it cannot place", () => {
    const areaReading = reading(null, 1, 3, "Hallway");
    it.each([
      ["wet", [reading("lost", 24, 2)]],
      ["dry", [reading("lost", 1, 2)]],
      ["unread", []],
    ] as const)("a %s point in no known area: every dry area is not confirmed", (_name, lost) => {
      const states = build([point("lost", { room: "Rear room" })], [areaReading, reading(null, 1, 3, "Kitchen"), ...lost], ["Hallway", "Kitchen"]);
      expect(states.map((s) => s.status)).toEqual(["not-confirmed", "not-confirmed"]);
      expect(states.map((s) => s.estimateLabel)).toEqual(Array(2).fill("Estimate: drying not confirmed for this area yet."));
    });
    it("a reading whose point was not loaded counts as unplaced", () => {
      expect(build([], [areaReading, reading("unknown", 24, 2)])[0].status).toBe("not-confirmed");
    });
    it("an area that is still wet keeps its own status", () => {
      expect(build([point("lost", { room: "Rear room" })], [reading(null, 24, 3, "Hallway")])[0].status).not.toBe("not-confirmed");
    });
  });

  it("places a point by its drawn room, by ID or name, and in both areas when its two rooms differ", () => {
    const wet = reading("p", 24, 2);
    const drawn = { room: "Rear", sketchRoomId: "room_1", sketchRoom: { name: "Lounge" } };
    expect(build([point("p", drawn)], [wet], ["room_1"])[0].status).toBe("needs-attention");
    expect(build([point("p", drawn)], [wet], ["Lounge"])[0].status).toBe("needs-attention");
    const both = build([point("p", { ...drawn, room: "Hallway" })], [wet, reading(null, 1, 3, "Hallway"), reading(null, 1, 3, "Lounge")], ["Hallway", "Lounge"]);
    expect(dry(both)).toEqual([false, false]);
  });
});
