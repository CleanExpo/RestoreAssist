import { describe, expect, it } from "vitest";
import { planStatusForLocks } from "../paid-base-plan-copy";

describe("planStatusForLocks", () => {
  it("opens paid features for a Founding Trial, stored as TRIAL", () => {
    expect(
      planStatusForLocks({ subscriptionStatus: "TRIAL", basePlanIncluded: true }),
    ).toBe("ACTIVE");
  });

  it("keeps an ordinary trial locked", () => {
    expect(
      planStatusForLocks({ subscriptionStatus: "TRIAL", basePlanIncluded: false }),
    ).toBe("TRIAL");
  });

  it("is null when there is no profile or plan", () => {
    expect(planStatusForLocks(null)).toBeNull();
    expect(planStatusForLocks({ subscriptionStatus: null })).toBeNull();
  });
});
