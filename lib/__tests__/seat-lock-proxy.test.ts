/**
 * D-029: the day 15 lock in proxy.ts. A technician whose free seat has ended cannot
 * write or open the dashboard, and can still sign in or out.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("next-auth/jwt", () => ({ getToken: vi.fn() }));
vi.mock("@/lib/rate-limiter", () => ({
  applyRateLimit: vi.fn().mockResolvedValue(null),
}));
vi.mock("@/lib/trial-handling", () => ({
  getTrialStatus: vi.fn().mockResolvedValue({ showHardWall: false }),
}));

vi.mock("@/lib/billing/seat-lock-check", () => ({ isSeatLockedFor: vi.fn() }));

import { getToken } from "next-auth/jwt";
import { isSeatLockedFor } from "@/lib/billing/seat-lock-check";
import { proxy } from "../../proxy";

function request(pathname: string, method = "GET") {
  const parsed = new URL(`http://test${pathname}`);
  return {
    nextUrl: {
      pathname,
      origin: "http://test",
      clone: () => new URL(`http://test${pathname}`),
      search: "",
      searchParams: parsed.searchParams,
    },
    url: `http://test${pathname}`,
    method,
    headers: new Headers({ origin: "http://test" }),
  } as never;
}

const signedIn = (seatLocked: boolean | undefined, seatUnknown?: boolean) =>
  vi.mocked(getToken).mockResolvedValue({
    sub: "tech",
    role: "USER",
    setupCompletedAt: "2026-01-01T00:00:00.000Z",
    seatLocked,
    seatUnknown,
  } as never);

describe("the day 15 seat lock", () => {
  beforeEach(() => vi.clearAllMocks());

  it("answers a write with 402 and tells offline queues to hold it", async () => {
    signedIn(true);
    const reply = await proxy(request("/api/inspections", "POST"));
    expect(reply.status).toBe(402);
    expect(reply.headers.get("x-restoreassist-offline-paused")).toBe("1");
  });

  it("sends the dashboard to the seat page", async () => {
    signedIn(true);
    const reply = await proxy(request("/dashboard"));
    expect(reply.status).toBe(307);
    expect(reply.headers.get("location")).toContain("/seat-required");
  });

  it("never stands between a trial email's link and stopping the emails", async () => {
    signedIn(true);
    for (let i = 0; i < 130; i++) {
      const reply = await proxy(request("/api/trial-feedback", "POST"));
      expect(reply.status).toBe(200);
    }
    // Only that exact path.
    expect((await proxy(request("/api/trial-feedback/x", "POST"))).status).toBe(402);
  });

  it("leaves signing in and out open", async () => {
    signedIn(true);
    const reply = await proxy(request("/api/auth/signout", "POST"));
    expect(reply.status).not.toBe(402);
  });

  it("does nothing once the seat is paid", async () => {
    signedIn(false);
    const write = await proxy(request("/api/inspections", "POST"));
    expect(write.status).not.toBe(402);
    const page = await proxy(request("/dashboard"));
    expect(page.headers.get("location") ?? "").not.toContain("/seat-required");
  });

  describe("when the session could not read the seats", () => {
    it.each([[undefined], [true], [false]])("asks for itself, whatever the last answer was (%s)", async (last) => {
      signedIn(last, true);
      vi.mocked(isSeatLockedFor).mockResolvedValue(true);
      expect((await proxy(request("/api/inspections", "POST"))).status).toBe(402);
      expect((await proxy(request("/dashboard"))).headers.get("location")).toContain("/seat-required");

      vi.mocked(isSeatLockedFor).mockResolvedValue(false);
      expect((await proxy(request("/api/inspections", "POST"))).status).toBe(200);
      expect((await proxy(request("/dashboard"))).headers.get("location") ?? "").not.toContain("/seat-required");
      expect(isSeatLockedFor).toHaveBeenCalledWith("tech");
    });

    it("saves nothing while it still can't tell, and offline queues hold the work", async () => {
      vi.mocked(isSeatLockedFor).mockRejectedValue(new Error("db down"));
      for (const last of [undefined, true, false]) {
        signedIn(last, true);
        const reply = await proxy(request("/api/inspections", "POST"));
        expect(reply.status).toBe(503);
        expect(reply.headers.get("x-restoreassist-offline-paused")).toBe("1");
      }
      // Pages go by the last answer.
      signedIn(true, true);
      expect((await proxy(request("/dashboard"))).headers.get("location")).toContain("/seat-required");
      signedIn(false, true);
      expect((await proxy(request("/dashboard"))).headers.get("location") ?? "").not.toContain("/seat-required");
    });

    it("asks nothing when the session knows", async () => {
      signedIn(false);
      await proxy(request("/api/inspections", "POST"));
      expect(isSeatLockedFor).not.toHaveBeenCalled();
    });
  });
});
