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

  it("accepts a small body even when Content-Length claims it is over 2 KB", async () => {
    const response = await post(JSON.stringify({ event: "signup_submitted" }), {
      "content-length": "3000",
    });
    expect(response.status).toBe(200);
  });

  it("stops reading once the real stream passes 2 KB, even if Content-Length says it is small", async () => {
    let pulled = 0;
    const body = new ReadableStream<Uint8Array>({
      pull(controller) {
        pulled += 1;
        controller.enqueue(new Uint8Array(1024));
      },
    });
    const { POST } = await import("../route");
    const response = await POST(
      new NextRequest("https://restoreassist.app/api/analytics/signup-funnel", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "content-length": "8",
          "x-forwarded-for": "198.51.100.8, 203.0.113.50",
        },
        body,
        duplex: "half",
      }),
    );
    expect(response.status).toBe(413);
    expect(pulled).toBeLessThan(8);
  });
});
