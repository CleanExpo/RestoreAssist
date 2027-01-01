/**
 * RA-9030: an anonymous GET of /signup must not write a row on every request.
 * The cap has its own test; this one proves the page asks it first.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

const { record, requestHeaders } = vi.hoisted(() => ({
  record: vi.fn(async () => undefined),
  requestHeaders: { current: new Headers() },
}));
vi.mock("next/headers", () => ({
  headers: async () => requestHeaders.current,
  cookies: async () => ({ get: () => undefined }),
}));
vi.mock("@/lib/analytics/record-signup-funnel", () => ({
  recordPublicFunnelEvent: record,
}));
vi.mock("@/app/signup/SignupForm", () => ({ default: () => null }));

import SignupPage from "@/app/signup/page";
import { resetSignupViewLimitForTests } from "@/lib/analytics/signup-view-limit";

beforeEach(() => {
  record.mockClear();
  resetSignupViewLimitForTests();
});

describe("/signup page view", () => {
  it("records ten views a minute from one address, then only renders", async () => {
    for (let i = 0; i < 25; i++) {
      // A new first hop each time: only the platform's last hop is the key.
      requestHeaders.current = new Headers({
        host: "restoreassist.app",
        "x-forwarded-for": `192.0.2.${i}, 203.0.113.50`,
      });
      expect(await SignupPage({})).toBeTruthy();
    }
    expect(record).toHaveBeenCalledTimes(10);
  });

  it("still records another address", async () => {
    for (const last of ["203.0.113.50", "203.0.113.51"]) {
      requestHeaders.current = new Headers({
        host: "restoreassist.app",
        "x-forwarded-for": last,
      });
      await SignupPage({});
    }
    expect(record).toHaveBeenCalledTimes(2);
  });
});
