import { describe, expect, it } from "vitest";
import {
  countedObservations,
  deriveCycleTimeObservations,
  evaluateClaimReadiness,
  type ObservationType,
  type PilotGroup,
  type PilotObservation,
} from "../nir-pilot-measurement";

let n = 0;
const seen = (
  claimId: string,
  observationType: ObservationType,
  value: number,
  extra: Partial<PilotObservation> = {},
): PilotObservation => ({
  id: String(++n).padStart(6, "0"),
  claimId,
  observationType,
  value,
  group: "nir",
  recordedByUserId: `person-${n}`,
  createdAt: new Date(n * 1000),
  ...extra,
});
const many = (count: number, make: (i: number) => PilotObservation) =>
  Array.from({ length: count }, (_, i) => make(i));
const rating = (value: number, recordedByUserId: string, at: number) =>
  seen("CLAIM-005", "technician_survey", value, {
    recordedByUserId,
    createdAt: new Date(at),
  });

describe("ease-of-use ratings", () => {
  it("counts one technician once, however often they rated", () => {
    const result = evaluateClaimReadiness(
      "CLAIM-005",
      many(20, (i) => rating(5, "same", i)),
    )!;
    expect(result.nirObservationCount).toBe(1);
    expect(result.readyToPromote).toBe(false);
  });

  it("goes by each technician's latest rating, whatever order they are read in", () => {
    const others = many(17, (i) => rating(5, `t${i}`, 1));
    const changed = ["a", "b", "c"].flatMap((who) => [
      rating(1, who, 200),
      rating(5, who, 100),
    ]);
    const { evaluation } = evaluateClaimReadiness("CLAIM-005", [...others, ...changed])!;
    expect(evaluation.metricValue).toBe(85);
    const better = changed.map((o) => ({ ...o, value: 6 - o.value }));
    expect(
      evaluateClaimReadiness("CLAIM-005", [...others, ...better])!.evaluation.metricValue,
    ).toBe(100);
  });

  it("leaves every other kind of observation alone", () => {
    const sessions = many(3, () =>
      seen("CLAIM-004", "adjuster_session", 30, { recordedByUserId: "admin" }),
    );
    expect(countedObservations(sessions)).toHaveLength(3);
  });

  it("does not count a closed survey as a rating", () => {
    const closed = many(20, () => seen("CLAIM-005", "technician_survey_dismissed", 0));
    expect(evaluateClaimReadiness("CLAIM-005", closed)!.nirObservationCount).toBe(0);
  });
});

describe("re-inspection rate", () => {
  const group = (count: number, name: PilotGroup) =>
    many(count, () => seen("CLAIM-003", "reinspection_event", 0, { group: name }));
  it.each([
    [49, false],
    [50, true],
  ])("with %i control claims, ready is %s", (control, ready) => {
    const result = evaluateClaimReadiness("CLAIM-003", [
      ...group(50, "nir"),
      ...group(control, "control"),
    ])!;
    expect(result.readyToPromote).toBe(ready);
    expect(result.evaluation.observationsNeeded).toBe(50 - control);
  });
});

describe("adjuster review time", () => {
  it.each([
    [28, false],
    [27.9, true],
  ])("a mean of %f minutes against 40 is enough: %s", (minutes, ready) => {
    const result = evaluateClaimReadiness("CLAIM-004", [
      ...many(60, () => seen("CLAIM-004", "adjuster_session", minutes)),
      ...many(60, () => seen("CLAIM-004", "adjuster_session", 40, { group: "control" })),
    ])!;
    expect(result.readyToPromote).toBe(ready);
  });
});

describe("cycle time", () => {
  const company = (id: string | null) =>
    deriveCycleTimeObservations(
      many(20, () => seen("", "cycle_time", 0)).map((o) => ({
        id: o.id,
        userId: "u",
        status: "COMPLETED",
        inspectionDate: "2026-12-01",
        completedAt: "2026-12-02",
      })),
      id,
    ).map((o) => ({ ...o, id: "x", createdAt: new Date(0) }));
  it("does not take inspections with no known company as a third company", () => {
    const two = [...company("a"), ...company("b")];
    expect(evaluateClaimReadiness("CLAIM-007", [...two, ...company(null)])!.readyToPromote).toBe(false);
    expect(evaluateClaimReadiness("CLAIM-007", [...two, ...company("c")])!.readyToPromote).toBe(true);
  });
});
