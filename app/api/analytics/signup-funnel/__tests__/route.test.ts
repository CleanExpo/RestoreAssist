import { beforeEach, describe, expect, it } from "vitest";
import { NextRequest } from "next/server";
import { resetSignupViewLimitForTests } from "@/lib/analytics/signup-view-limit";

beforeEach(() => {
  resetSignupViewLimitForTests();
});

function post(body: string, headers?: Record<string, string>) {
  return import("../route").then(({ POST }) =>
    POST(
      new NextRequest("https://restoreassist.app/api/analytics/signup-funnel", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-forwarded-for": "198.51.100.8, 203.0.113.50",
          ...headers,
        },
        body,
      }),
    ),
  );
}

describe("POST /api/analytics/signup-funnel", () => {
  it("rejects any event other than signup_submitted", async () => {
    const response = await post(JSON.stringify({ event: "signup_succeeded" }));
    expect(response.status).toBe(400);
  });

  it("stops a burst from one address before another database write", async () => {
    let last = 0;
    for (let i = 0; i < 11; i++) {
      const response = await post(JSON.stringify({ event: "signup_submitted" }));
      last = response.status;
    }
    expect(last).toBe(429);
  });

  it("rejects a declared body over 2 KB", async () => {
    const response = await post(JSON.stringify({ event: "signup_submitted" }), {
      "content-length": "3000",
    });
    expect(response.status).toBe(413);
  });
});
