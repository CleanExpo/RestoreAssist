/**
 * RA-9098: Testing Library's findBy* and waitFor give up after 1 s by default.
 * The fake APIs in our component tests answer at once, so a slow, shared CI
 * runner is the only thing that can push a wait past 1 s, and then an
 * unrelated pull request goes red. The limit is set once for every test file
 * in config/vitest.testing-library.ts; this test fails if that setup is
 * removed, unregistered or lowered.
 */
import { getConfig } from "@testing-library/dom";
import { describe, expect, it } from "vitest";

describe("Testing Library wait limit", () => {
  it("is long enough for a slow CI runner and still well inside the 20 s test timeout", () => {
    const { asyncUtilTimeout } = getConfig();
    expect(asyncUtilTimeout).toBeGreaterThanOrEqual(10_000);
    expect(asyncUtilTimeout).toBeLessThan(20_000);
  });
});
