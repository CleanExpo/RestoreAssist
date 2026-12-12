/**
 * RA-9098: Testing Library's findBy* and waitFor give up after 1 s by default.
 * The fake APIs in our component tests answer at once, so a slow, shared CI
 * runner is the only thing that can push a wait past 1 s, and then an
 * unrelated pull request goes red. The limit is set once for every test file
 * in config/vitest.testing-library.ts; this test fails if that setup is
 * removed, unregistered or lowered, or if the limit and the test timeout in
 * config/vitest.config.js drift apart so far that a failing test would end in
 * a bare timeout instead of Testing Library's "Unable to find" message.
 */
import { getConfig } from "@testing-library/dom";
import { describe, expect, it } from "vitest";
import vitestConfig from "../../config/vitest.config.js";

describe("Testing Library wait limit", () => {
  const { asyncUtilTimeout } = getConfig();
  const { testTimeout, hookTimeout } = vitestConfig.test;

  it("is long enough for a slow CI runner", () => {
    // The CI failures stopped at 1039 ms and 1166 ms; 5 s is the floor.
    expect(asyncUtilTimeout).toBeGreaterThanOrEqual(5_000);
  });

  it("leaves room for two failing waits inside one test or hook", () => {
    // Two waits that never succeed must both end, each with its own Testing
    // Library message, before the test or hook timeout fires.
    expect(2 * asyncUtilTimeout).toBeLessThan(testTimeout);
    expect(2 * asyncUtilTimeout).toBeLessThan(hookTimeout);
  });
});
