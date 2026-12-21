import { describe, it, expect } from "vitest";
import {
  assessDryingGroups,
  latestMonitoringReadingsForDryingGoal,
} from "../latest-monitoring-readings";

describe("latestMonitoringReadingsForDryingGoal", () => {
  it("drops baseline rows and keeps only the latest per location+surface", () => {
    const result = latestMonitoringReadingsForDryingGoal([
      {
        id: "1",
        location: "Bathroom",
        surfaceType: "drywall",
        moistureLevel: 28,
        isBaseline: false,
        createdAt: "2026-01-01T00:00:00Z",
      },
      {
        id: "2",
        location: "Bathroom",
        surfaceType: "drywall",
        moistureLevel: 14,
        isBaseline: false,
        createdAt: "2026-01-03T00:00:00Z",
      },
      {
        id: "3",
        location: "Hall",
        surfaceType: "drywall",
        moistureLevel: 8,
        isBaseline: true,
        createdAt: "2026-01-04T00:00:00Z",
      },
    ]);

    expect(result).toHaveLength(1);
    expect(result[0].id).toBe("2");
    expect(result[0].moistureLevel).toBe(14);
  });

  it("excludes invalidated readings", () => {
    const result = latestMonitoringReadingsForDryingGoal([
      {
        id: "1",
        location: "Bathroom",
        surfaceType: "drywall",
        moistureLevel: 99,
        invalidatedAt: "2026-01-01T00:00:00Z",
        createdAt: "2026-01-01T00:00:00Z",
      },
      {
        id: "2",
        location: "Bathroom",
        surfaceType: "drywall",
        moistureLevel: 12,
        createdAt: "2026-01-02T00:00:00Z",
      },
    ]);
    expect(result).toHaveLength(1);
    expect(result[0].id).toBe("2");
  });
});

// RA-9240: a reading does not record which spot it was taken at, so a later dry
// reading can come from a different spot than an earlier wet one.
describe("latestMonitoringReadingsForDryingGoal: a dry reading never hides a wet one (RA-9240)", () => {
  const row = (id: string, moistureLevel: number, recordedAt: string | null, extra: Record<string, unknown> = {}) => ({
    id,
    location: "Bathroom",
    surfaceType: "timber",
    moistureLevel,
    unit: null as string | null,
    isBaseline: false,
    invalidatedAt: null,
    recordedAt,
    ...extra,
  });
  const standing = (...rows: ReturnType<typeof row>[]) =>
    latestMonitoringReadingsForDryingGoal(rows).map((r) => r.id);

  it("keeps the wet reading when a dry one with the same name was taken later in the visit", () => {
    expect(
      standing(
        row("wet", 30, "2026-12-01T00:00:00Z"),
        row("dry", 10, "2026-12-01T00:20:00Z"),
      ),
    ).toEqual(["wet"]);
  });

  it("gives the same answer whatever order the rows arrive in, even at one timestamp", () => {
    const wet = row("wet", 30, "2026-12-01T00:00:00Z");
    const dry = row("dry", 10, "2026-12-01T00:00:00Z");
    expect(standing(wet, dry)).toEqual(["wet"]);
    expect(standing(dry, wet)).toEqual(["wet"]);
  });

  it("keeps the earlier wet reading when the latest visit took fewer readings", () => {
    expect(
      standing(
        row("wet", 30, "2026-12-01T00:00:00Z"),
        row("dry", 10, "2026-12-01T00:20:00Z"),
        row("later", 9, "2026-12-03T00:00:00Z"),
      ),
    ).toEqual(["wet"]);
  });

  it("clears it once a later visit takes as many readings and all are dry", () => {
    expect(
      standing(
        row("wet", 30, "2026-12-01T00:00:00Z"),
        row("dry", 10, "2026-12-01T00:20:00Z"),
        row("again-1", 9, "2026-12-03T00:00:00Z"),
        row("again-2", 11, "2026-12-03T00:20:00Z"),
        row("last", 8, "2026-12-05T00:00:00Z"),
      ),
    ).toEqual(["again-2"]);
  });

  it("a middle visit that took fewer readings does not clear the first one", () => {
    expect(
      standing(
        row("wet-1", 30, "2026-12-01T00:00:00Z"),
        row("wet-2", 28, "2026-12-01T00:10:00Z"),
        row("mid", 9, "2026-12-03T00:00:00Z"),
        row("last", 9, "2026-12-05T00:00:00Z"),
      ),
    ).toEqual(["wet-1"]);
  });

  it("one visit that runs past midnight is still one visit", () => {
    // 23:50 and 00:10 in Brisbane
    expect(
      standing(
        row("wet", 30, "2026-12-01T13:50:00Z"),
        row("dry", 10, "2026-12-01T14:10:00Z"),
      ),
    ).toEqual(["wet"]);
  });

  it("a wet reading with no date is never cleared by a dated dry one", () => {
    expect(standing(row("undated", 30, null), row("dry", 10, "2026-12-03T00:00:00Z"))).toEqual(["undated"]);
  });

  it("an undated dry reading does not count towards re-reading an earlier visit", () => {
    expect(
      standing(
        row("wet", 30, "2026-12-01T00:00:00Z"),
        row("dry", 10, "2026-12-01T00:20:00Z"),
        row("later", 9, "2026-12-03T00:00:00Z"),
        row("undated", 9, null),
      ),
    ).toEqual(["wet"]);
  });

  it("a humidity or temperature reading never clears a wet moisture reading, or counts as a re-read", () => {
    expect(
      standing(
        row("wet", 30, "2026-12-01T00:00:00Z"),
        row("rh", 10, "2026-12-03T00:00:00Z", { unit: "RH" }),
      ),
    ).toEqual(["wet"]);
  });

  it("a reading in a unit nobody recognises stays beside the dry one, so the material is not dry", () => {
    expect(
      standing(
        row("odd", 5, "2026-12-01T00:00:00Z", { unit: "%WME" }),
        row("dry", 10, "2026-12-01T00:20:00Z"),
      ),
    ).toEqual(["odd", "dry"]);
  });

  it("two different places never share a group, whatever characters their names hold", () => {
    expect(
      standing(
        row("wet", 30, "2026-12-01T00:00:00Z", { location: "A|B", surfaceType: "C" }),
        row("dry", 10, "2026-12-03T00:00:00Z", { location: "A", surfaceType: "B|C" }),
      ),
    ).toEqual(["wet", "dry"]);
  });

  it("still lets one later reading replace one earlier reading", () => {
    expect(
      standing(row("wet", 30, "2026-12-01T00:00:00Z"), row("dry", 10, "2026-12-03T00:00:00Z")),
    ).toEqual(["dry"]);
  });
});

describe("assessDryingGroups: the one verdict per location and material (RA-9240)", () => {
  const row = (
    moistureLevel: number,
    recordedAt: string,
    extra: Partial<{ surfaceType: string; unit: string | null; isBaseline: boolean }> = {},
  ) => ({
    location: "Bathroom",
    surfaceType: "timber",
    moistureLevel,
    unit: null as string | null,
    isBaseline: false,
    invalidatedAt: null,
    recordedAt,
    ...extra,
  });
  const DAY1 = "2026-12-01T00:00:00Z";
  const DAY3 = "2026-12-03T00:00:00Z";
  const statuses = (rows: ReturnType<typeof row>[], refs = {}, stored?: Record<string, number>) =>
    assessDryingGroups(rows, refs, stored).map((g) => g.status);

  it.each(["RH", "CELSIUS", "%WME"])("a material with only a %s reading is not assessed", (unit) => {
    expect(statuses([row(5, DAY1, { unit })])).toEqual(["not-assessed"]);
  });

  it("an unknown unit never makes a material wet, and a dry one beside it is not dry", () => {
    expect(statuses([row(90, DAY1, { unit: "%WME" }), row(10, DAY1)])).toEqual(["not-assessed"]);
    expect(statuses([row(5, DAY1, { unit: "%WME" }), row(40, DAY1)])).toEqual(["wet"]);
  });

  it("only moisture readings count towards re-reading an earlier wet visit", () => {
    // Two wet spots, then one dry reading and one humidity or unknown reading.
    for (const unit of ["RH", "%WME"]) {
      expect(
        statuses([row(40, DAY1), row(38, DAY1), row(10, DAY3), row(10, DAY3, { unit })]),
      ).toEqual(["wet"]);
    }
  });

  it("a later full visit replaces a reading nobody could judge", () => {
    expect(statuses([row(5, DAY1, { unit: "%WME" }), row(10, DAY3)])).toEqual(["dry"]);
  });

  it("starts each material from its own first moisture reading", () => {
    const [timber, concrete] = assessDryingGroups(
      [
        row(60, "2026-11-30T00:00:00Z", { unit: "RH" }),
        row(35, DAY1),
        row(8, DAY1, { surfaceType: "concrete" }),
        row(20, DAY3),
      ],
      {},
    );
    expect([timber.start?.moistureLevel, concrete.start?.moistureLevel]).toEqual([35, 8]);
  });

  it("uses the reference reading, then the stored target, then the guide", () => {
    const rows = [row(15, DAY1)];
    expect(statuses(rows)).toEqual(["dry"]);
    expect(statuses(rows, {}, { Timber: 12 })).toEqual(["drying"]);
    expect(statuses(rows, { timber: 16 }, { Timber: 12 })).toEqual(["dry"]);
    expect(statuses(rows, { timber: 12 }, { Timber: 19 })).toEqual(["drying"]);
  });
});
