import { describe, it, expect } from "vitest";
import { assessCurrentDrying } from "@/lib/moisture/current-drying";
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

// The client view words certification's own result (lib/moisture/current-drying.ts).
describe("buildDryingTimeline — the same answer as the drying certificate", () => {
  type Place = { sketchRoomId?: string; sketchRoom?: { name: string } };
  type P = { id: string; room: string; status: string } & Place;
  const DRY = 1;
  const WET = 24;
  const point = (id: string, room: string, over: Partial<P> = {}): P => ({ id, room, status: "ACTIVE", ...over });
  const reading = (at: P | string, moistureLevel: number, day = 2) => {
    const p = typeof at === "string" ? null : at;
    return {
      location: p ? `${p.room} · north wall` : (at as string),
      surfaceType: "plasterboard",
      moistureLevel,
      recordedAt: new Date(Date.UTC(2026, 11, day)),
      createdAt: new Date(Date.UTC(2026, 11, day)),
      isBaseline: false,
      isMonitoringPoint: true,
      unit: "PERCENT_MC",
      invalidatedAt: null,
      pointId: p?.id ?? null,
      point: p && { status: p.status, room: p.room },
      sketchRoomId: p?.sketchRoomId ?? null,
      sketchRoom: p?.sketchRoom ?? null,
    };
  };
  type R = ReturnType<typeof reading>;
  const run = (rooms: string[], points: P[], readings: R[], openVisit: { visitNumber: number } | null = null) => {
    const required = points.filter((p) => p.status !== "REMOVED");
    const states = buildDryingTimeline({
      areas: rooms.map((roomZoneId, i) => ({ id: `a${i}`, roomZoneId })),
      readings: readings as never,
      points: required as never,
      openVisit,
      now: new Date(Date.UTC(2026, 11, 5)),
    });
    const certificate = assessCurrentDrying(readings as never, required as never, {}, openVisit);
    return { states, dry: states.map(isAreaAtDryingGoal), status: states.map((s) => s.status), met: certificate.met };
  };

  it("a wet point linked to a drawn room with a different name: no area looks dry", () => {
    const wet = point("wet", "Rear", { sketchRoomId: "room_1", sketchRoom: { name: "Sunroom" } });
    const { dry, status, met } = run(["Kitchen", "Hallway"], [wet], [reading(wet, WET), reading("Kitchen", DRY), reading("Hallway", DRY)]);
    expect(met).toBe(false);
    expect(dry).toEqual([false, false]);
    expect(status).toEqual(["not-confirmed", "not-confirmed"]);
  });

  it.each([
    ["by ID", "room_1", { sketchRoomId: "room_1", sketchRoom: { name: "Sunroom" } }],
    ["by name", "Sunroom", { sketchRoomId: "room_1", sketchRoom: { name: "Sunroom" } }],
  ])("a wet point in a drawn room that names the area %s shows there", (_how, area, drawn) => {
    const wet = point("wet", "Rear", drawn);
    expect(run([area], [wet], [reading(wet, WET), reading(area, DRY, 3)]).status).toEqual(["needs-attention"]);
  });

  describe('"Kitchen & Dining", however it was stored', () => {
    const plain = "Kitchen & Dining";
    const once = sanitizeString(plain, 200);
    const twice = sanitizeString(once, 200); // the form saves back the name it loaded
    const stored = [plain, once, twice];
    it.each(stored.flatMap((area) => stored.map((room) => [area, room] as const)))("area %s, point in %s", (area, room) => {
      const p = point("p", room);
      const wet = run([area], [p], [reading(p, WET), reading(area, DRY, 3)]);
      expect(wet).toMatchObject({ dry: [false], status: ["needs-attention"], met: false });
      expect(run([area], [p], [reading(p, DRY), reading(area, DRY, 3)])).toMatchObject({ dry: [true], met: true });
    });
    it("two spellings of one room stay two spots, as in the certificate", () => {
      const { dry, met } = run([once], [], [reading(plain, WET, 2), reading(once, DRY, 3)]);
      expect({ dry, met }).toEqual({ dry: [false], met: false });
    });
  });

  it("a dry reading speaks only for its own room; a wet one holds back every room it names", () => {
    const drawnKitchen = point("p", "Dining Room", { sketchRoomId: "room_1", sketchRoom: { name: "Kitchen" } });
    const rooms = ["Kitchen", "Dining Room"];
    const labels = (readings: R[], points: P[] = []) => run(rooms, points, readings).states.map((s) => s.areaLabel);
    expect(labels([reading(drawnKitchen, DRY)], [drawnKitchen])).toEqual(["Kitchen"]);
    expect(labels([reading("Shed adjoining Kitchen", DRY)])).toEqual([]);
    expect(labels([reading("Kitchen wall adjoining Dining Room", DRY)])).toEqual(["Kitchen"]);
    const wet = run(rooms, [drawnKitchen], [reading(drawnKitchen, WET), reading("Kitchen", DRY), reading("Dining Room", DRY)]);
    expect(wet).toMatchObject({ dry: [false, false], met: false });
  });

  it("an unread point: waiting in its own area, not confirmed everywhere when its area is unknown", () => {
    expect(run(["Kitchen", "Hallway"], [point("u", "kitchen")], [reading("Hallway", DRY)]).status).toEqual(["awaiting-reading", "on-track"]);
    expect(run(["Kitchen", "Hallway"], [point("u", "Shed")], [reading("Kitchen", DRY), reading("Hallway", DRY)]).status).toEqual(["not-confirmed", "not-confirmed"]);
  });

  it("an open visit: nothing is confirmed until it is submitted", () => {
    expect(run(["Kitchen"], [], [reading("Kitchen", DRY)], { visitNumber: 2 })).toMatchObject({ status: ["not-confirmed"], met: false });
  });

  it("removed material counts for neither", () => {
    const gone = point("gone", "Shed", { status: "REMOVED" });
    expect(run(["Kitchen"], [gone], [reading(gone, WET), reading("Kitchen", DRY)])).toMatchObject({ dry: [true], met: true });
  });

  it("agrees with the certificate on 2,000 generated jobs", () => {
    let seed = 2872;
    const next = (n: number) => (seed = (seed * 48271) % 2147483647) % n;
    const pick = <T,>(list: T[]) => list[next(list.length)];
    const names = ["Kitchen", " kitchen", "Kitchen & Dining", "Kitchen &amp; Dining", "Kitchen &amp;amp; Dining", "Bedroom", "Bedroom 2", "Hallway", "Shed"];
    let metJobs = 0;
    let shownDry = 0;
    for (let i = 0; i < 2000; i += 1) {
      const rooms = [...new Set(Array.from({ length: 1 + next(3) }, () => pick(names)))];
      const points = Array.from({ length: next(4) }, (_, n) =>
        point(`p${n}`, pick(names), {
          status: pick(["ACTIVE", "ACTIVE", "STOPPED", "REMOVED"]),
          ...(next(3) === 0 && { sketchRoomId: `room_${n}`, sketchRoom: { name: pick(names) } }),
        }),
      );
      const level = () => (next(4) === 0 ? WET : DRY);
      const readings = [
        ...points.filter(() => next(6) > 0).map((p) => reading(p, level(), 1 + next(4))),
        ...Array.from({ length: next(4) }, () => reading(pick(names), level(), 1 + next(4))),
      ];
      const job = { rooms, points, readings, openVisit: next(8) === 0 ? { visitNumber: 2 } : null };
      const { dry, met } = run(rooms, points, readings, job.openVisit);
      if (met) expect(dry, JSON.stringify(job)).toEqual(dry.map(() => true));
      else if (dry.length > 0) expect(dry.every(Boolean), JSON.stringify(job)).toBe(false);
      metJobs += Number(met);
      shownDry += Number(dry.some(Boolean));
    }
    // Both outcomes were really exercised.
    expect(metJobs).toBeGreaterThan(100);
    expect(shownDry).toBeGreaterThan(metJobs / 2);
  });
});
