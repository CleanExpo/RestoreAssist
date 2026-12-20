/**
 * RA-9030: the submit beacon is sent from our own /signup page. Behind the
 * production listener the request URL carries the listener address, so the
 * site's host has to come from the headers or every cookieless submit is
 * recorded as sent by an outside site.
 */
import { NextRequest } from "next/server";
import { beforeEach, describe, expect, it, vi } from "vitest";

const { record } = vi.hoisted(() => ({
  record: vi.fn(async (_event: { attribution?: { referrer?: string } | null }) => undefined),
}));
vi.mock("@/lib/analytics/record-signup-funnel", () => ({
  recordPublicFunnelEventWithin: record,
}));

import { resetSignupViewLimitForTests } from "@/lib/analytics/signup-view-limit";
import { POST } from "../route";

beforeEach(() => {
  record.mockClear();
  resetSignupViewLimitForTests();
});

describe("submit beacon behind the listener address", () => {
  it.each([
    ["https://restoreassist.app/signup", undefined],
    ["https://chatgpt.com/", "chatgpt.com"],
  ])("referrer %s is stored as %s", async (referer, stored) => {
    const response = await POST(
      new NextRequest("https://0.0.0.0:3000/api/analytics/signup-funnel", {
        method: "POST",
        headers: { host: "restoreassist.app", referer },
        body: JSON.stringify({ event: "signup_submitted" }),
      }),
    );
    expect(response.status).toBe(200);
    expect(record).toHaveBeenCalledTimes(1);
    expect(record.mock.calls[0][0].attribution?.referrer).toBe(stored);
  });
});
