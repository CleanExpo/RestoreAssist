import { afterEach, describe, expect, it, vi } from "vitest";
import { parseApiError } from "../client/parse-api-error";
import { fetchWithRetry, parseRetryAfter } from "../fetch-with-retry";

describe("parseRetryAfter (RA-9287)", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it.each(["-1", "-5", "-0.5", "-5, -5", "-1e-999"])(
    "ignores the negative wait %s instead of retrying at once",
    (header) => {
      expect(parseRetryAfter(header)).toBeNull();
    },
  );

  it.each([null, "", " ", "not-a-date", "5, 5", "5, -5"])("ignores the unusable value %j", (header) => {
    expect(parseRetryAfter(header)).toBeNull();
  });

  it.each([
    ["0", 0],
    ["60", 60],
    ["61", 60],
    [" 5 ", 5],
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

describe("callers of parseRetryAfter (RA-9287)", () => {
  const limited = (retryAfter: string) =>
    new Response(null, { status: 429, headers: { "retry-after": retryAfter } });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("does not retry when the wait is negative", async () => {
    const fetchMock = vi.fn(async () => limited("-5"));
    vi.stubGlobal("fetch", fetchMock);
    const result = await fetchWithRetry("/api/invoices");
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(result).toMatchObject({ retried: false, retryAfterSeconds: null });
    expect(result.response.status).toBe(429);
  });

  it("retries once when the wait is zero", async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(limited("0"))
      .mockResolvedValueOnce(new Response(null, { status: 200 }));
    vi.stubGlobal("fetch", fetchMock);
    const result = await fetchWithRetry("/api/invoices");
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(result).toMatchObject({ retried: true, retryAfterSeconds: 0 });
    expect(result.response.status).toBe(200);
  });

  it("tells the user to wait a second when the wait is zero", async () => {
    const parsed = await parseApiError(limited("0"));
    expect(parsed.retryAfterSeconds).toBe(0);
    expect(parsed.message).toBe("Too many requests — try again in a second.");
  });

  it("tells the user to wait a moment, not a second, when the wait is negative", async () => {
    const parsed = await parseApiError(limited("-5"));
    expect(parsed.retryAfterSeconds).toBeUndefined();
    expect(parsed.message).toBe(
      "You're sending requests too quickly. Please wait a moment and try again.",
    );
  });
});
