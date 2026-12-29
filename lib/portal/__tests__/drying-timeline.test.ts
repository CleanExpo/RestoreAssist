import { describe, it, expect } from "vitest";
import {
  buildDryingTimeline as buildTimeline,
  DRY_COMPLETE_ESTIMATE_LABEL,
  isAreaAtDryingGoal,
  type BuildDryingTimelineInput,
  type DryingTimelineReadingInput,
} from "../drying-timeline";

/** Fills in the fields a reading has when nothing special was recorded. */
const buildDryingTimeline = ({
  readings,
  ...input
}: Omit<BuildDryingTimelineInput, "readings"> & { readings: Array<Partial<DryingTimelineReadingInput>> }) =>
  buildTimeline({
    ...input,
    readings: readings.map((r, i) => ({
      id: `r${i}`,
      depth: null,
      sketchRoomId: null,
      mapX: null,
      mapY: null,
      unit: null,
      isBaseline: false,
      invalidatedAt: null,
      ...r,
    })) as DryingTimelineReadingInput[],
  });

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
    // The one number a client reads is a day in the estimate's date.
    const withoutDates = serialized.replace(/dry by \d{2} \w+ \d{4}/g, "");
    expect(withoutDates).not.toContain("19"); // timber dryThreshold
    expect(withoutDates).not.toContain("1.5"); // plasterboard dryThreshold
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

it.each([
  ["a temperature", { moistureLevel: 1, unit: "CELSIUS" }],
  ["a reading with only a reference on the other scale", { moistureLevel: 5, unit: "PERCENT_MC" }],
])("%s never makes a wet area complete", (_what, latest) => {
  const row = { location: "Hall", surfaceType: "timber", isBaseline: false, invalidatedAt: null };
  const [area] = buildDryingTimeline({
    areas: [{ id: "a", roomZoneId: "Hall" }],
    readings: [
      { ...row, location: "Study", moistureLevel: 10, unit: "WME", isBaseline: true, recordedAt: FIVE_DAYS_AGO },
      { ...row, moistureLevel: 25, unit: "WME", recordedAt: FIVE_DAYS_AGO },
      { ...row, ...latest, recordedAt: NOW },
    ],
    now: NOW,
  });
  expect(isAreaAtDryingGoal(area)).toBe(false);
});

it("the wet point is what holds the area, not only the one that can't be compared", () => {
  const row = { location: "Hall", surfaceType: "timber", isBaseline: false, invalidatedAt: null };
  const states = (...readings: object[]) =>
    buildDryingTimeline({
      areas: [{ id: "a", roomZoneId: "Hall" }],
      readings: [
        { ...row, location: "Study", moistureLevel: 10, unit: "WME", isBaseline: true, recordedAt: FIVE_DAYS_AGO },
        ...readings,
      ] as never,
      now: NOW,
    });
  const wet = { ...row, moistureLevel: 25, unit: "WME", recordedAt: FIVE_DAYS_AGO };
  const dry = { ...row, moistureLevel: 9, unit: "WME", recordedAt: NOW };
  expect(states(wet).some(isAreaAtDryingGoal)).toBe(false);
  expect(states(wet, dry).some(isAreaAtDryingGoal)).toBe(true);
  // High, but on the scale without a reference: no date can be promised.
  const [uncomparable] = states({ ...row, moistureLevel: 60, unit: "PERCENT_MC", recordedAt: NOW });
  expect(uncomparable.estimateLabel).toMatch(/need another reading/);
});

describe("an honest estimate (RA-8804)", () => {
  const CHECKING = "Estimate: we're still checking this area's readings.";
  const areas = [{ id: "a", roomZoneId: "Hall" }];
  const at = (moistureLevel: number, recordedAt: Date, over = {}) => ({ location: "Hall", surfaceType: "timber", moistureLevel, recordedAt, ...over });

  it("gives no date that has already gone", () => {
    const long = new Date("2026-04-01T00:00:00Z");
    const [area] = buildDryingTimeline({ areas, readings: [at(30, long)], now: NOW });
    expect(area).toMatchObject({ status: "needs-attention", estimateLabel: expect.not.stringMatching(/\d/) });
  });

  it("forecasts to the job's own reference, not the guide", () => {
    // 15 is dry by the timber guide, so only the 12 reference gives it a date to come.
    const [area] = buildDryingTimeline({
      areas,
      readings: [at(12, FIVE_DAYS_AGO, { location: "Study", isBaseline: true }), at(15, NOW)],
      now: NOW,
    });
    const date = /dry by (.*)\./.exec(area.estimateLabel)?.[1];
    expect(new Date(date!).getTime()).toBeGreaterThan(NOW.getTime());
  });

  it("is not complete while a same-named room on another floor is wet", () => {
    const hall = (sketchRoomId: string, level: number, when: Date) =>
      at(level, when, { sketchRoomId, sketchRoom: { name: "Hall" }, depth: "Surface" });
    const readings = [hall("ground", 30, FIVE_DAYS_AGO), hall("first", 10, NOW)];
    expect(buildDryingTimeline({ areas, readings, now: NOW }).some(isAreaAtDryingGoal)).toBe(false);
    // The wet floor read dry as well is what finishes it.
    const both = [...readings, hall("ground", 10, NOW)];
    expect(buildDryingTimeline({ areas, readings: both, now: NOW }).some(isAreaAtDryingGoal)).toBe(true);
  });

  it("is not complete while another depth is wet", () => {
    const [area] = buildDryingTimeline({
      areas,
      readings: [at(30, FIVE_DAYS_AGO, { depth: "Deep" }), at(10, NOW, { depth: "Surface" })],
      now: NOW,
    });
    expect(isAreaAtDryingGoal(area)).toBe(false);
  });

  it("counts a point in one area only: a dry Master Bedroom doesn't finish the Bedroom", () => {
    const rooms = [{ id: "b", roomZoneId: "Bedroom" }, { id: "m", roomZoneId: "Master Bedroom" }];
    for (const location of ["Master Bedroom", "Master Bedroom north wall"]) {
      const states = buildDryingTimeline({ areas: rooms, readings: [at(10, NOW, { location })], now: NOW });
      expect(states.map((s) => s.areaId)).toEqual(["m"]);
      expect(isAreaAtDryingGoal(states[0])).toBe(true);
    }
  });

  it.each(["Master-Bedroom", "Master  Bedroom", "master-bedroom north wall"])("a wet point at %s is the Master Bedroom's, not the Bedroom's", (location) => {
    const rooms = [{ id: "b", roomZoneId: "Bedroom" }, { id: "m", roomZoneId: "Master Bedroom" }];
    const readings = [at(10, NOW, { location: "Bedroom" }), at(10, NOW, { location: "Master Bedroom" }), at(30, NOW, { location })];
    const [bedroom, master] = buildDryingTimeline({ areas: rooms, readings, now: NOW });
    expect(isAreaAtDryingGoal(bedroom)).toBe(true);
    expect(isAreaAtDryingGoal(master)).toBe(false);
  });

  it("finishes no area, and gives no date, when a point could be in two", () => {
    const rooms = [{ id: "k", roomZoneId: "Kitchen" }, { id: "p", roomZoneId: "Pantry" }];
    const between = at(10, NOW, { location: "Kitchen / Pantry wall" });
    for (const readings of [[between], [between, at(10, NOW, { location: "Kitchen" })]]) {
      const states = buildDryingTimeline({ areas: rooms, readings, now: NOW });
      expect(states).toHaveLength(2);
      for (const { estimateLabel } of states) expect(estimateLabel).toBe(CHECKING);
    }
  });

  it.each([
    ["Kitchen 2 m from door", "Kitchen", "Kitchen 2"],
    ["Master Bedroom / Bedroom", "Bedroom", "Master Bedroom"],
  ])("a wet point at %s finishes neither %s nor %s", (location, one, other) => {
    const rooms = [one, other].map((roomZoneId) => ({ id: roomZoneId, roomZoneId }));
    const readings = [at(10, NOW, { location: one }), at(10, NOW, { location: other }), at(28, NOW, { location })];
    const states = buildDryingTimeline({ areas: rooms, readings, now: NOW });
    expect(states.map((s) => s.estimateLabel)).toEqual([CHECKING, CHECKING]);
  });

  it("claims no progress in either room while the unplaced point is wet, even with a date to give", () => {
    const rooms = [{ id: "k", roomZoneId: "Kitchen" }, { id: "p", roomZoneId: "Pantry" }];
    const readings = [at(10, NOW, { location: "Kitchen" }), at(16, NOW, { location: "Kitchen / Pantry" }), at(12, NOW, { location: "Study", isBaseline: true })];
    expect(buildDryingTimeline({ areas: rooms, readings, now: NOW })).toMatchObject([
      { areaId: "k", status: "needs-attention", estimateLabel: CHECKING },
      { areaId: "p", status: "needs-attention", estimateLabel: CHECKING },
    ]);
  });

  it.each([
    ["Master–Bedroom wall", ["Master Bedroom", "Bedroom"], ["Master Bedroom"]],
    ["Master - Bedroom wall", ["Master Bedroom", "Bedroom"], ["Master Bedroom", "Bedroom"]],
    ["Kitchen — floor / Pantry", ["Kitchen", "Pantry"], ["Kitchen", "Pantry"]],
  ])("a wet point at '%s' is never missed in a room it names", (location, names, wet) => {
    const states = buildDryingTimeline({
      areas: names.map((roomZoneId) => ({ id: roomZoneId, roomZoneId })),
      readings: [...names.map((name) => at(10, NOW, { location: name })), at(30, NOW, { location })],
      now: NOW,
    });
    expect(states.filter((s) => s.estimateLabel !== DRY_COMPLETE_ESTIMATE_LABEL).map((s) => s.areaId)).toEqual(wet);
  });

  it.each(["Kitchen — floor", "Kitchen — skirting"])("a wet point at %s keeps the Kitchen from being complete", (location) => {
    const [area] = buildDryingTimeline({
      areas: [{ id: "k", roomZoneId: "Kitchen" }],
      readings: [at(10, NOW, { location: "Kitchen" }), at(30, NOW, { location })],
      now: NOW,
    });
    expect(area).toMatchObject({ status: "needs-attention", estimateLabel: CHECKING });
  });
});
