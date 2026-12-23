import { describe, expect, it } from "vitest";
import { PILOT_COMMITTED_ROWS, pilotCommittedUsd } from "../committed-cost";

type Reservation = Parameters<typeof pilotCommittedUsd>[0];

const committed = (rows: Partial<Reservation>) =>
  pilotCommittedUsd({
    judgeCostUsd: null,
    adjusterCostUsd: null,
    failedAttemptCostUsd: 0,
    assessmentGenerations: [],
    generationReceipts: [],
    judgeReceipts: [],
    adjusterReceipts: [],
    ...rows,
  });

const receipt = (status: string, costUsd: number, assessmentGenerationId: string | null = null) => ({
  status,
  costUsd,
  authorisedMaxCostUsd: 0.05,
  assessmentGenerationId,
});

describe("pilotCommittedUsd", () => {
  it.each([
    ["SUCCEEDED", 0.02, 0.02],
    ["FAILED", 0.04, 0.04],
    ["OVERAGE", 0.09, 0.09],
    ["NOT_CHARGED", 0, 0],
    ["PENDING", 0.05, 0.05],
    ["UNRESOLVED", 0.01, 0.05],
    ["UNRESOLVED", 0.09, 0.09],
    ["a status added later", 0.01, 0.05],
  ])("counts a %s receipt costing %d as %d", (status, costUsd, total) => {
    expect(committed({ generationReceipts: [receipt(status, costUsd)] })).toBeCloseTo(total, 10);
  });

  it("counts a saved assessment once when its receipt is finished", () => {
    expect(
      committed({
        assessmentGenerations: [{ id: "a", costEstimateUsd: 0.02 }],
        generationReceipts: [receipt("SUCCEEDED", 0.02, "a")],
      }),
    ).toBeCloseTo(0.02, 10);
  });

  it("counts a saved assessment as well as the hold until then", () => {
    expect(
      committed({
        assessmentGenerations: [{ id: "a", costEstimateUsd: 0.07 }],
        generationReceipts: [receipt("PENDING", 0.05)],
      }),
    ).toBeCloseTo(0.12, 10);
  });

  it("adds every part", () => {
    expect(
      committed({
        judgeCostUsd: 1,
        adjusterCostUsd: 2,
        failedAttemptCostUsd: 4,
        assessmentGenerations: [{ id: "b", costEstimateUsd: 8 }],
        generationReceipts: [receipt("FAILED", 16)],
        judgeReceipts: [{ authorisedMaxCostUsd: 32, costUsd: 32 }],
        adjusterReceipts: [{ authorisedMaxCostUsd: 1, costUsd: 64 }],
      }),
    ).toBe(127);
  });

  it("is not a number when a stored cost is not one", () => {
    expect(committed({ generationReceipts: [receipt("FAILED", Number.NaN)] })).toBeNaN();
  });

  it("reads every generation receipt, and only unfinished judge and adjuster ones", () => {
    const unfinished = { status: { in: ["PENDING", "UNRESOLVED"] } };
    expect(PILOT_COMMITTED_ROWS.generationReceipts).not.toHaveProperty("where");
    expect(PILOT_COMMITTED_ROWS.judgeReceipts.where).toEqual(unfinished);
    expect(PILOT_COMMITTED_ROWS.adjusterReceipts.where).toEqual(unfinished);
  });
});
