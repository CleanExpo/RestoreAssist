import { describe, it, expect } from "vitest";
import {
  buildDryingTimeline,
  DRY_COMPLETE_ESTIMATE_LABEL,
  isAreaAtDryingGoal,
  NOT_ASSESSED_ESTIMATE_LABEL,
  OVERDUE_ESTIMATE_LABEL,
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

// RA-9240: two spots in one room can share a location name and a material.
describe("buildDryingTimeline: a dry spot never hides a wet one (RA-9240)", () => {
  const areas = [{ id: "area_b", roomZoneId: "Bathroom" }];
  const reading = (
    moistureLevel: number,
    recordedAt: string,
    extra: Partial<{ location: string; surfaceType: string; unit: string | null }> = {},
  ) => ({
    location: "Bathroom",
    surfaceType: "timber",
    moistureLevel,
    recordedAt,
    isBaseline: false,
    unit: null,
    invalidatedAt: null,
    ...extra,
  });
  const atGoal = (...readings: ReturnType<typeof reading>[]) =>
    isAreaAtDryingGoal(
      buildDryingTimeline({ areas, readings, now: new Date("2026-12-06T00:00:00Z") })[0],
    );

  it("is not complete when a dry reading follows a wet one in the same visit", () => {
    expect(atGoal(reading(30, "2026-12-05T00:00:00Z"), reading(10, "2026-12-05T00:20:00Z"))).toBe(false);
  });

  it("is not complete when the latest visit took fewer readings than an earlier wet one", () => {
    expect(
      atGoal(
        reading(30, "2026-12-01T00:00:00Z"),
        reading(10, "2026-12-01T00:20:00Z"),
        reading(10, "2026-12-05T00:00:00Z"),
      ),
    ).toBe(false);
  });

  it("is complete once a visit takes as many readings and all are dry", () => {
    expect(
      atGoal(
        reading(30, "2026-12-01T00:00:00Z"),
        reading(10, "2026-12-01T00:20:00Z"),
        reading(12, "2026-12-05T00:00:00Z"),
        reading(10, "2026-12-05T00:20:00Z"),
      ),
    ).toBe(true);
  });

  it("a temperature reading alone never makes an area complete", () => {
    expect(atGoal(reading(18, "2026-12-05T00:00:00Z", { unit: "CELSIUS" }))).toBe(false);
  });

  it("a wet reading whose room name differs only in case or spaces still counts", () => {
    expect(
      atGoal(
        reading(10, "2026-12-05T00:00:00Z"),
        reading(30, "2026-12-05T00:20:00Z", { location: "bathroom " }),
      ),
    ).toBe(false);
  });

  const area = (
    readings: ReturnType<typeof reading>[],
    extra: Partial<Parameters<typeof buildDryingTimeline>[0]> = {},
  ) =>
    buildDryingTimeline({ areas, readings, now: new Date("2026-12-06T00:00:00Z"), ...extra })[0];
  const DAY1 = "2026-12-05T00:00:00Z";

  it.each(["RH", "CELSIUS", "%WME"])(
    "a dry material beside one with only a %s reading does not complete the area",
    (unit) => {
      const state = area([
        reading(10, DAY1),
        reading(5, DAY1, { surfaceType: "plasterboard", unit }),
      ]);
      expect(state.status).toBe("not-assessed");
      expect(state.estimateLabel).toBe(NOT_ASSESSED_ESTIMATE_LABEL);
      expect(isAreaAtDryingGoal(state)).toBe(false);
    },
  );

  it("gives no date for a drying material beside one that could not be assessed", () => {
    const state = area([
      reading(24, DAY1),
      reading(5, DAY1, { surfaceType: "plasterboard", unit: "RH" }),
    ]);
    expect(state).toMatchObject({
      status: "not-assessed",
      estimateLabel: NOT_ASSESSED_ESTIMATE_LABEL,
    });
  });

  it("a history cut short is never complete and never gets a date", () => {
    for (const level of [10, 24, 60]) {
      expect(area([reading(level, DAY1)], { historyCutShort: true })).toMatchObject({
        status: "not-assessed",
        estimateLabel: NOT_ASSESSED_ESTIMATE_LABEL,
      });
    }
  });

  it("judges on the stored target the certificate uses, and a reference overrides it", () => {
    const readings = [reading(15, DAY1)];
    expect(isAreaAtDryingGoal(area(readings))).toBe(true);
    expect(isAreaAtDryingGoal(area(readings, { storedTargets: { timber: 12 } }))).toBe(false);
    expect(
      isAreaAtDryingGoal(
        area([...readings, { ...reading(16, DAY1), location: "Hall", isBaseline: true }], {
          storedTargets: { timber: 12 },
        }),
      ),
    ).toBe(true);
  });

  it("projects to the material's own goal: a stricter goal takes longer", () => {
    // 40% to 30% drops under a 35% target within days, and never under 5% as fast.
    const readings = [reading(40, DAY1)];
    const days = (target: number) =>
      area(readings, { storedTargets: { timber: target } }).estimateLabel;
    expect(days(35)).not.toBe(days(5));
  });

  it.each([
    [12, 40, "needs-attention"],
    [15, 22, "on-track"],
  ])("a wall that got wetter (%i then %i) is not expected dry today", (first, later, status) => {
    const state = buildDryingTimeline({
      areas: [{ id: "a", roomZoneId: "Hall" }],
      readings: [
        { ...reading(first, new Date("2026-12-01T00:00:00Z")), location: "Hall" },
        { ...reading(later, new Date("2026-12-10T00:00:00Z")), location: "Hall" },
      ],
      now: new Date("2026-12-11T00:00:00Z"),
    })[0];
    expect(state.status).toBe(status);
    expect(state.estimateLabel).toMatch(/dry by \d\d \w+ 20\d\d/);
    expect(state.estimateLabel).not.toContain("11 December 2026");
  });

  it("a wet area whose projected days have run out gets no date and needs attention", () => {
    const state = buildDryingTimeline({
      areas: [{ id: "a", roomZoneId: "Hall" }],
      readings: [{ ...reading(21, new Date("2026-08-01T00:00:00Z")), location: "Hall" }],
      now: new Date("2026-12-11T00:00:00Z"),
    })[0];
    expect(state.status).toBe("needs-attention");
    expect(state.estimateLabel).toBe(OVERDUE_ESTIMATE_LABEL);
    expect(state.estimateLabel).not.toMatch(/\d/);
  });
});
