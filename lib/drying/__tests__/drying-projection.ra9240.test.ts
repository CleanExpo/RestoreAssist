/**
 * RA-9240: the job's projection joined the highest reading to whichever material
 * had the most readings, so a wet timber figure could be run on concrete's curve.
 */
import { describe, expect, it } from "vitest";
import { projectDrying } from "../drying-projection";

const DAY1 = "2026-12-01T00:00:00Z";
const reading = (surfaceType: string, moistureLevel: number, extra: Record<string, unknown> = {}) => ({
  location: "Lounge",
  surfaceType,
  moistureLevel,
  unit: null as string | null,
  isBaseline: false,
  invalidatedAt: null as string | null,
  recordedAt: DAY1,
  ...extra,
});
const project = (
  readings: ReturnType<typeof reading>[],
  extra: { cutShort?: boolean; storedTargets?: Record<string, number> } = {},
) =>
  projectDrying(
    { readings, cutShort: extra.cutShort ?? false },
    {
      storedTargets: extra.storedTargets,
      category: "Category 2",
      waterClass: "Class 2",
      roomVolumeM3: 25,
      dehumidifierCapacityLpd: 50,
    },
  );

describe("projectDrying (RA-9240)", () => {
  it("runs each material from its own reading to its own target", () => {
    // Timber holds the highest reading, concrete the most readings.
    const readings = [
      reading("timber", 45),
      reading("concrete", 6),
      reading("concrete", 5),
      reading("concrete", 5),
    ];
    const { targetCurve, projectedCompletion } = project(readings);
    const pair = [targetCurve?.daily[0].targetMC, targetCurve?.finalMC];
    expect([[45, 19], [6, 3.5]]).toContainEqual(pair);
    expect(projectedCompletion?.surfaceType).toBe(pair[0] === 45 ? "timber" : "concrete");
  });

  it("a material already at its goal is left out of the projection", () => {
    const { targetCurve } = project([reading("timber", 10), reading("concrete", 6)]);
    expect([targetCurve?.daily[0].targetMC, targetCurve?.finalMC]).toEqual([6, 3.5]);
  });

  it("the reference reading overrides the stored target, which overrides the guide", () => {
    const wet = [reading("timber", 45)];
    expect(project(wet).targetCurve?.finalMC).toBe(19);
    expect(project(wet, { storedTargets: { timber: 14 } }).targetCurve?.finalMC).toBe(14);
    const withReference = [...wet, reading("timber", 12, { location: "Hall", isBaseline: true })];
    expect(project(withReference, { storedTargets: { timber: 14 } }).targetCurve?.finalMC).toBe(12);
  });

  it("starts from the first visit while the material has only got drier", () => {
    const { targetCurve } = project([
      reading("timber", 30),
      reading("timber", 24, { recordedAt: "2026-12-03T00:00:00Z" }),
    ]);
    expect(targetCurve?.daily[0].targetMC).toBe(30);
  });

  it.each([12, 30])("starts again from a later, wetter reading (first visit %i)", (first) => {
    const { targetCurve, projectedCompletion } = project([
      reading("timber", first),
      reading("timber", 44, { recordedAt: "2026-12-10T00:00:00Z" }),
    ]);
    expect(targetCurve?.daily[0].targetMC).toBe(44);
    expect(projectedCompletion?.day).toBeGreaterThan(0);
  });

  it("ignores invalidated and baseline readings", () => {
    const { targetCurve } = project([
      reading("timber", 30),
      reading("timber", 90, { invalidatedAt: DAY1 }),
      reading("timber", 80, { isBaseline: true, unit: "RH" }),
    ]);
    expect(targetCurve?.daily[0].targetMC).toBe(30);
  });

  const none = { targetCurve: null, projectedCompletion: null };

  it.each(["RH", "CELSIUS", "%WME"])("a %s reading alone gives no estimate", (unit) => {
    expect(project([reading("timber", 55, { unit })])).toEqual({ ...none, projectionStatus: "no_data" });
  });

  it("gives no estimate beside a material nobody could assess", () => {
    expect(project([reading("timber", 45), reading("concrete", 55, { unit: "RH" })])).toEqual({
      ...none,
      projectionStatus: "not_enough_evidence",
    });
  });

  it("gives no estimate from a history cut short", () => {
    expect(project([reading("timber", 45)], { cutShort: true })).toEqual({
      ...none,
      projectionStatus: "not_enough_evidence",
    });
  });

  it("says at goal, with no date, once everything is dry", () => {
    expect(project([reading("timber", 10)])).toEqual({ ...none, projectionStatus: "at_goal" });
    expect(project([])).toEqual({ ...none, projectionStatus: "no_data" });
  });
});
