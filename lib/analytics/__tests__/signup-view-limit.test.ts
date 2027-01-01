import { describe, expect, it } from "vitest";
import {
  clientIpFromHeaders,
  resetSignupViewLimitForTests,
  signupViewLimitEntriesForTests,
  takeSignupViewSlot,
} from "../signup-view-limit";

describe("sign-up view write cap", () => {
  it("allows a burst from one address, then stops until the window moves", () => {
    resetSignupViewLimitForTests();
    const now = 1_000_000;
    for (let i = 0; i < 10; i++) {
      expect(takeSignupViewSlot("203.0.113.8", now)).toBe(true);
    }
    expect(takeSignupViewSlot("203.0.113.8", now)).toBe(false);
    expect(takeSignupViewSlot("203.0.113.8", now + 60_000)).toBe(true);
  });

  it("stops the instance once the shared cap is full", () => {
    resetSignupViewLimitForTests();
    const now = 2_000_000;
    for (let i = 0; i < 120; i++) {
      expect(takeSignupViewSlot(`198.51.100.${i}`, now)).toBe(true);
    }
    expect(takeSignupViewSlot("203.0.113.9", now)).toBe(false);
  });

  it("drops expired addresses and keeps an active budget", () => {
    resetSignupViewLimitForTests();
    for (let i = 0; i < 70; i++) takeSignupViewSlot(`198.51.100.${i}`, 0);
    expect(takeSignupViewSlot("203.0.113.20", 70_000)).toBe(true);
    expect(signupViewLimitEntriesForTests()).toBe(1);
    expect(takeSignupViewSlot("203.0.113.20", 70_000)).toBe(true);
  });

  it("uses the last forwarded hop, which the platform appends", () => {
    const headers = new Headers({
      "x-forwarded-for": "1.2.3.4, 203.0.113.10",
      "x-real-ip": "198.51.100.1",
    });
    expect(clientIpFromHeaders(headers)).toBe("203.0.113.10");
    expect(clientIpFromHeaders(new Headers())).toBe("unknown");
  });
});
