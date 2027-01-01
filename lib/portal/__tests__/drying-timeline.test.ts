import { describe, it, expect } from "vitest";
import {
  buildDryingTimeline,
  DRY_COMPLETE_ESTIMATE_LABEL,
  isAreaAtDryingGoal,
} from "../drying-timeline";

const NOW = new Date("2026-07-05T00:00:00Z");
const FIVE_DAYS_AGO = new Date("2026-06-30T00:00:00Z");

describe("buildDryingTimeline", () => {
  it("marks an area on-track when the latest reading tracks the expected target curve", () => {
    const states = buildDryingTimeline({ sharedRoomNames: [],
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

  it("never calls an area complete on a dry surface while the subsurface is wet (RA-9362)", () => {
    const at = (depth: string, moistureLevel: number, recordedAt: Date) => ({
      location: "Lounge", surfaceType: "plasterboard", depth, moistureLevel, recordedAt,
      isBaseline: false, unit: null, invalidatedAt: null,
    });
    const complete = (...readings: ReturnType<typeof at>[]) =>
      isAreaAtDryingGoal(buildDryingTimeline({ sharedRoomNames: [], areas: [{ id: "a", roomZoneId: "Lounge" }], readings, now: NOW })[0]);
    expect(complete(at("Subsurface", 40, FIVE_DAYS_AGO), at("Surface", 1, NOW))).toBe(false);
    expect(complete(at("Surface", 40, FIVE_DAYS_AGO), at("Surface", 1, NOW))).toBe(true);
  });

  it("flags an area needs-attention when it sits well above the expected target curve", () => {
    const states = buildDryingTimeline({ sharedRoomNames: [],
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
    const states = buildDryingTimeline({ sharedRoomNames: [],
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
    const states = buildDryingTimeline({ sharedRoomNames: [],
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
    const states = buildDryingTimeline({ sharedRoomNames: [],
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
    const states = buildDryingTimeline({ sharedRoomNames: [],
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

    const plasterboardStillWet = buildDryingTimeline({ sharedRoomNames: [],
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

    const bothDry = buildDryingTimeline({ sharedRoomNames: [],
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
      buildDryingTimeline({ sharedRoomNames: [],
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
    const states = buildDryingTimeline({ sharedRoomNames: [],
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
    const states = buildDryingTimeline({ sharedRoomNames: [],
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
    const states = buildDryingTimeline({ sharedRoomNames: [],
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
    const states = buildDryingTimeline({ sharedRoomNames: [],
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

describe("buildDryingTimeline — a job with permanent monitoring points", () => {
  const row = (location: string, moistureLevel: number) => ({
    location, surfaceType: "plasterboard", moistureLevel, recordedAt: NOW, isBaseline: false, unit: "PERCENT_MC", invalidatedAt: null,
  });
  const areas = ["Kitchen", "Hallway", "Not measured"].map((roomZoneId, i) => ({ id: `a${i}`, roomZoneId }));
  const readings = [row("Kitchen", 1), row("Hallway", 24)];

  it("shows every area as not confirmed, whatever its readings say", () => {
    const states = buildDryingTimeline({ areas, readings, sharedRoomNames: [], points: [{ id: "p1" }], now: NOW });
    expect(states).toEqual(areas.map((a) => ({
      areaId: a.id, areaLabel: a.roomZoneId, status: "not-confirmed", estimateLabel: "Estimate: drying not confirmed for this area yet.",
    })));
    expect(states.some(isAreaAtDryingGoal)).toBe(false);
  });

  it("without points, keeps the per-area view", () => {
    const states = buildDryingTimeline({ areas, readings, sharedRoomNames: [], points: [], now: NOW });
    expect(states.map((s) => [s.areaLabel, s.status, isAreaAtDryingGoal(s)])).toEqual([["Kitchen", "on-track", true], ["Hallway", "on-track", false]]);
  });
});

describe("buildDryingTimeline - meter scales and depth labels (RA-9362)", () => {
  const row = (moistureLevel: number, recordedAt: Date, over: object = {}) => ({
    location: "Hall",
    surfaceType: "timber",
    depth: "Surface",
    moistureLevel,
    recordedAt,
    isBaseline: false,
    unit: "PERCENT_MC",
    invalidatedAt: null,
    ...over,
  });
  const label = (...readings: ReturnType<typeof row>[]) =>
    buildDryingTimeline({ sharedRoomNames: [], areas: [{ id: "h", roomZoneId: "Hall" }], readings, now: NOW })[0].estimateLabel;

  it("a dry reading on one meter scale never finishes a wet one on the other", () => {
    const refs = ["WME", "PERCENT_MC"].map((unit) =>
      row(12, FIVE_DAYS_AGO, { location: "Hallway", isBaseline: true, unit }),
    );
    const wet = row(40, FIVE_DAYS_AGO, { unit: "WME" });
    expect(label(wet, row(8, NOW))).not.toBe(DRY_COMPLETE_ESTIMATE_LABEL);
    expect(label(...refs, wet, row(8, NOW))).not.toBe(DRY_COMPLETE_ESTIMATE_LABEL);
    expect(label(...refs, wet, row(8, NOW), row(11, NOW, { unit: "WME" }))).toBe(DRY_COMPLETE_ESTIMATE_LABEL);
  });

  it("holds a reading to the reference taken on its own scale", () => {
    const refs = [
      row(9, FIVE_DAYS_AGO, { location: "Hallway", isBaseline: true, unit: "WME" }),
      row(14, NOW, { location: "Hallway", isBaseline: true }),
    ];
    expect(label(...refs, row(12, NOW, { unit: "WME" }))).not.toBe(DRY_COMPLETE_ESTIMATE_LABEL);
  });

  it("reads 'surface' and ' Surface' as one depth, and ignores humidity", () => {
    expect(
      label(row(40, FIVE_DAYS_AGO, { depth: " surface" }), row(8, NOW), row(70, NOW, { unit: "RH" })),
    ).toBe(DRY_COMPLETE_ESTIMATE_LABEL);
  });

  it.each(["PERCENT_MC", "WME"])("a %s reading isn't dry by the guide when its reference names no scale", (unit) => {
    const ref = row(10, FIVE_DAYS_AGO, { location: "Hallway", isBaseline: true, unit: null });
    expect(label(ref, row(15, NOW, { unit }))).not.toBe(DRY_COMPLETE_ESTIMATE_LABEL);
    // The guide's values aren't WME figures, so without a reference WME is never called dry.
    const alone = label(row(15, NOW, { unit }));
    if (unit === "WME") expect(alone).not.toBe(DRY_COMPLETE_ESTIMATE_LABEL);
    else expect(alone).toBe(DRY_COMPLETE_ESTIMATE_LABEL);
  });

  it.each([
    ["Timber / Hardwood", "timber"],
    ["timber", " Timber /  hardwood "],
  ])("holds %s's reference against a reading typed as %s", (referenceName, typed) => {
    const ref = (unit: string | null) =>
      row(7, FIVE_DAYS_AGO, { location: "Hallway", isBaseline: true, surfaceType: referenceName, unit });
    const reading = row(11, NOW, { surfaceType: typed });
    for (const unit of ["PERCENT_MC", "WME", null]) {
      expect(label(ref(unit), reading)).not.toBe(DRY_COMPLETE_ESTIMATE_LABEL);
    }
    expect(label(ref("PERCENT_MC"), row(6, NOW, { surfaceType: typed }))).toBe(DRY_COMPLETE_ESTIMATE_LABEL);
  });

  it("a later dry reading finishes a wet one typed under the guide's other name", () => {
    expect(label(row(40, FIVE_DAYS_AGO, { surfaceType: "Timber / Hardwood" }), row(8, NOW))).toBe(
      DRY_COMPLETE_ESTIMATE_LABEL,
    );
  });

  // What the client is told and what can be signed come from one judge.
  it.each([
    ["an older wet reading at another pin", [[40, { mapX: 0.1, mapY: 0.1 }], [7, { mapX: 0.9, mapY: 0.1 }]], false],
    ["the same pin read again", [[40, { mapX: 0.1, mapY: 0.1 }], [7, { mapX: 0.1, mapY: 0.1 }]], true],
    ["plasterboard under its two names, still over its guide", [[21, { surfaceType: "Plasterboard / Drywall" }], [9, { surfaceType: "plasterboard" }]], false],
    ["timber under its two names, under its guide", [[25, { surfaceType: "Timber / Hardwood" }], [17, { surfaceType: "timber" }]], true],
    ["WME readings with no WME reference", [[30, { unit: "WME" }], [17, { unit: "WME" }]], false],
    ["a later reading with no meter scale", [[8, {}], [7, { unit: null, depth: "Subsurface" }]], false],
  ] as Array<[string, Array<[number, object]>, boolean]>)("%s", (_what, readings, complete) => {
    const rows = readings.map(([level, over], i) => row(level, i ? NOW : FIVE_DAYS_AGO, over));
    expect(label(...rows) === DRY_COMPLETE_ESTIMATE_LABEL).toBe(complete);
  });

  it("two readings taken at one moment: the wetter one stands, in either order", () => {
    const wet = row(40, NOW);
    const dry = row(7, NOW, { surfaceType: "Timber / Hardwood" });
    for (const rows of [[wet, dry], [dry, wet]]) expect(label(...rows)).not.toBe(DRY_COMPLETE_ESTIMATE_LABEL);
  });

  it("two references taken at one moment: the stricter one is the goal, in either order", () => {
    const ref = (level: number, surfaceType: string) =>
      row(level, FIVE_DAYS_AGO, { location: "Hallway", isBaseline: true, isMonitoringPoint: false, surfaceType });
    const refs = [ref(7, "timber"), ref(18, "Timber / Hardwood")];
    for (const pair of [refs, [...refs].reverse()]) {
      expect(label(...pair, row(12, NOW))).not.toBe(DRY_COMPLETE_ESTIMATE_LABEL);
    }
  });

  it("a wet point left behind by a dry one nearby isn't called complete, or behind schedule", () => {
    const [state] = buildDryingTimeline({
      areas: [{ id: "a", roomZoneId: "Hall" }],
      sharedRoomNames: [],
      readings: [row(40, FIVE_DAYS_AGO, { mapX: 0.1, mapY: 0.1 }), row(7, NOW, { mapX: 0.9, mapY: 0.1 })],
      now: NOW,
    });
    expect(isAreaAtDryingGoal(state)).toBe(false);
    expect(state.status).toBe("on-track");
  });
});

describe("buildDryingTimeline - what the sign-off knows, the client's view knows (RA-9362)", () => {
  const reading = (id: string, moistureLevel: number, recordedAt: Date, over: object = {}) => ({
    id, location: "Hall", surfaceType: "timber", depth: "Surface", moistureLevel, recordedAt,
    isBaseline: false, isMonitoringPoint: true, unit: "PERCENT_MC", invalidatedAt: null, ...over,
  });
  const complete = (over: object) =>
    buildDryingTimeline({
      areas: [{ id: "h", roomZoneId: "Hall" }], readings: [], sharedRoomNames: [], now: NOW, ...over,
    })[0].estimateLabel === DRY_COMPLETE_ESTIMATE_LABEL;

  it("goes by the goal kept with the job", () => {
    const readings = [reading("a", 20, NOW)];
    expect(complete({ readings })).toBe(false);
    expect(complete({ readings, materialTargets: { timber: 21 } })).toBe(true);
  });

  it("a dry reading can't finish a wet one when two rooms share the name", () => {
    const readings = [reading("a", 40, FIVE_DAYS_AGO), reading("b", 8, NOW)];
    expect(complete({ readings })).toBe(true);
    expect(complete({ readings, sharedRoomNames: ["hall"] })).toBe(false);
  });

  it("goes by the technician's answer that a later reading is the same point", () => {
    const readings = [
      reading("a", 40, FIVE_DAYS_AGO, { mapX: 0.1, mapY: 0.1 }),
      reading("b", 8, NOW, { mapX: 0.9, mapY: 0.1 }),
    ];
    expect(complete({ readings })).toBe(false);
    expect(complete({ readings, finalReadingsSnapshot: { measuredAgain: { a: "b" } } })).toBe(true);
  });

  const hall = (readings: ReturnType<typeof reading>[]) =>
    buildDryingTimeline({ areas: [{ id: "h", roomZoneId: "Hall" }], readings, sharedRoomNames: [], now: NOW });

  it("a wet point typed as 'hall ' still belongs to the Hall", () => {
    const wet = [reading("a", 40, FIVE_DAYS_AGO), reading("c", 38, NOW, { location: " hall " })];
    const dryWall = reading("b", 0.5, NOW, { surfaceType: "plasterboard" });
    for (const readings of [wet, [...wet, dryWall]]) {
      const [state] = hall(readings);
      expect(state.estimateLabel).not.toBe(DRY_COMPLETE_ESTIMATE_LABEL);
      expect(state.status).toBe("needs-attention");
    }
  });

  it.each(["Timber", "Timber / Hardwood", " timber "])(
    "timber that isn't drying needs attention when it is typed as %j the second time",
    (surfaceType) => {
      const again = (over: object) => hall([reading("a", 40, FIVE_DAYS_AGO), reading("b", 40, NOW, over)]);
      expect(again({ surfaceType })).toEqual(again({}));
      expect(again({ surfaceType })[0].status).toBe("needs-attention");
    },
  );

  it("the forecast is the same whichever name the material was first typed under", () => {
    const from = (surfaceType: string) =>
      hall([reading("a", 40, FIVE_DAYS_AGO, { surfaceType }), reading("b", 30, NOW)]);
    expect(from("Timber / Hardwood")).toEqual(from("timber"));
  });

  it("a withdrawn reading changes nothing the client sees", () => {
    const kept = [reading("a", 40, FIVE_DAYS_AGO), reading("b", 24, NOW)];
    const withdrawn = [reading("c", 90, NOW), reading("d", 90, new Date(FIVE_DAYS_AGO.getTime() - 864e5))].map((r) => ({
      ...r,
      invalidatedAt: NOW,
    }));
    expect(hall([...kept, ...withdrawn])).toEqual(hall(kept));
  });

  it("two readings at one moment give one answer, in either order", () => {
    const tied = [reading("a", 40, FIVE_DAYS_AGO), reading("b", 5, FIVE_DAYS_AGO)];
    expect(hall(tied)).toEqual(hall([...tied].reverse()));
    const later = [reading("c", 39, NOW), reading("d", 20, NOW)];
    expect(hall([...tied, ...later])).toEqual(hall([...later.reverse(), ...tied]));
  });
});
