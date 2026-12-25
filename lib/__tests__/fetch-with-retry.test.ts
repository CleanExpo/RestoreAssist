import { afterEach, describe, expect, it, vi } from "vitest";
import { parseRetryAfter } from "../fetch-with-retry";

describe("parseRetryAfter (RA-9287)", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it.each(["-1", "-5", "-0.5"])(
    "ignores the negative wait %s instead of retrying at once",
    (header) => {
      expect(parseRetryAfter(header)).toBeNull();
    },
  );

  it.each([null, "", "not-a-date"])("ignores the unusable value %s", (header) => {
    expect(parseRetryAfter(header)).toBeNull();
  });

  it.each([
    ["0", 0],
    ["60", 60],
    ["61", 60],
  ])("reads %s seconds as %i, never more than a minute", (header, expected) => {
    expect(parseRetryAfter(header)).toBe(expected);
  });

  it.each([
    ["rounds a part second up", "Thu, 01 Jan 2026 00:00:10 GMT", 10],
    ["caps a distant date at a minute", "Thu, 01 Jan 2026 01:00:00 GMT", 60],
    ["treats a past date as no wait", "Wed, 31 Dec 2025 23:59:00 GMT", 0],
  ])("%s", (_name, header, expected) => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-01-01T00:00:00.500Z"));
    expect(parseRetryAfter(header)).toBe(expected);
  });
});
