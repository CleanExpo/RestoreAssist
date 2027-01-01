/**
 * Permanent monitoring points and the drying sign-off: a point read again is
 * the same place without asking, cut-out material has nothing to dry, and a job
 * without points is judged, and versioned, exactly as it was before points.
 */
import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import { currentReadings } from "@/lib/moisture/current-readings";
import { evidenceVersion, judgeDrying, type DryingEvidence, type DryingReading } from "../evidence";

const row = (id: string, day: number, over: object = {}) =>
  ({
    id, location: "Hall", surfaceType: "timber", depth: "Surface", affectedArea: null,
    sketchRoomId: null, sketchRoom: null, mapX: null, mapY: null, moistureLevel: 8, unit: null,
    isBaseline: false, isMonitoringPoint: true, invalidatedAt: null,
    recordedAt: new Date(Date.UTC(2026, 11, day)), createdAt: new Date(Date.UTC(2026, 11, day)),
    pointId: null, point: null, ...over,
  }) as DryingReading;
const on = (pointId: string, status = "ACTIVE") => ({ pointId, point: { room: "Hall", status } });
const reference = row("ref", 1, { location: "Study", moistureLevel: 12, isBaseline: true, isMonitoringPoint: false });
const judge = (rows: DryingReading[], over: Partial<DryingEvidence> = {}) =>
  judgeDrying({ rows: [reference, ...rows], sharedRoomNames: [], ...over }, {});

describe("permanent points in the drying sign-off", () => {
  it("a later dry reading replaces a wet one on the same point, whatever its words or room name", () => {
    const rows = [
      row("wet", 2, { ...on("p1"), moistureLevel: 30 }),
      row("dry", 3, { ...on("p1"), location: "Hallway north wall" }),
    ];
    const judged = judge(rows, { sharedRoomNames: ["hall"] });
    expect(judged.met).toBe(true);
    // Proven to be the same place, so there is no wet reading to own up to.
    expect(judged.points.flatMap((p) => p.replaced)).toEqual([]);
  });

  it("a dry reading on another point never stands in for a wet one, and nobody is asked", () => {
    const judged = judge([row("wet", 2, { ...on("p1"), moistureLevel: 30 }), row("dry", 3, on("p2"))]);
    expect(judged.met).toBe(false);
    expect(judged.above.map((p) => p.later)).toEqual([[]]);
  });

  it("one meter scale never stands in for the other on the same point", () => {
    const rows = [
      row("wet", 2, { ...on("p1"), moistureLevel: 30, unit: "WME" }),
      row("dry", 3, { ...on("p1"), unit: "PERCENT_MC" }),
    ];
    expect(judge(rows).met).toBe(false);
  });

  it("removed material has nothing to dry, but still counts for the class and the scope", () => {
    const cut = row("cut", 2, { ...on("p1", "REMOVED"), moistureLevel: 40 });
    expect(judge([cut, row("dry", 3, on("p2"))]).met).toBe(true);
    expect(judge([cut]).met).toBe(false);
    expect(currentReadings([cut]).map((p) => p.row.id)).toEqual(["cut"]);
  });

  it("an unread point or an open visit holds the sign-off, and is named", () => {
    const dry = [row("dry", 3, on("p1"))];
    const round = { points: [{ id: "p1", room: "Hall", position: null }], openVisitNumber: null };
    expect(judge(dry, { round }).met).toBe(true);
    const unread = judge(dry, { round: { ...round, points: [...round.points, { id: "p2", room: "Bath", position: "floor" }] } });
    expect(unread.outstanding).toEqual(["No valid reading yet: Bath (floor)."]);
    expect(judge(dry, { round: { ...round, openVisitNumber: 4 } }).outstanding).toEqual([
      "Visit 4 has not been submitted. Submit it first.",
    ]);
  });

  it("undoing a removal is a change to the evidence; stopping a dry point is not", () => {
    const version = (status: string) => evidenceVersion(judge([row("a", 2, on("p1", status))]));
    expect(version("REMOVED")).not.toBe(version("ACTIVE"));
    expect(version("STOPPED")).toBe(version("ACTIVE"));
  });

  it("keeps the version of a job without points, so sign-offs already made still stand", () => {
    const plain = row("a", 2);
    const before = [reference, plain].map((r) =>
      JSON.stringify([
        r.id, r.location, r.surfaceType, r.depth, r.affectedArea, r.sketchRoomId, undefined, undefined, r.mapX, r.mapY,
        r.unit, r.moistureLevel, r.isBaseline, r.isMonitoringPoint, r.recordedAt, r.invalidatedAt,
      ]),
    ).sort();
    expect(evidenceVersion(judge([plain]))).toBe(
      createHash("sha256").update(JSON.stringify([before, [], []])).digest("hex"),
    );
  });
});
