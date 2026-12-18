/**
 * Marketing paths bypass the login and setup gates, owned paths keep them, and
 * the iOS shell is still sent to /login from the trial entry points. Each case
 * runs the real proxy() with a signed-in owner whose setup is unfinished.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("next-auth/jwt", () => ({ getToken: vi.fn() }));
vi.mock("@/lib/rate-limiter", () => ({
  applyRateLimit: vi.fn().mockResolvedValue(null),
}));
vi.mock("@/lib/trial-handling", () => ({
  getTrialStatus: vi.fn().mockResolvedValue({ showHardWall: false }),
}));

import { getToken } from "next-auth/jwt";
import { IOS_SHELL_UA_TOKEN } from "@/lib/capacitor";
import { proxy } from "../../proxy";

function request(pathname: string, headers: Record<string, string> = {}, method = "GET") {
  const url = `http://test${pathname}`;
  return {
    nextUrl: {
      pathname,
      origin: "http://test",
      clone: () => new URL(url),
      search: "",
      searchParams: new URL(url).searchParams,
    },
    url,
    method,
    headers: new Headers({ origin: "http://test", ...headers }),
  } as never;
}

beforeEach(() => {
  vi.clearAllMocks();
  process.env.SETUP_WIZARD_ENABLED = "true";
  vi.mocked(getToken).mockResolvedValue({ sub: "owner", role: "OWNER" } as never);
});

describe("proxy gates after the markdown catch-all", () => {
  it("does not apply the setup gate to a marketing page, and varies on Accept", async () => {
    const reply = await proxy(request("/pricing"));
    expect(reply.status).toBe(200);
    expect(reply.headers.get("location")).toBeNull();
    expect(reply.headers.get("vary")?.toLowerCase()).toContain("accept");
    expect(getToken).not.toHaveBeenCalled();
  });

  it("still applies the setup gate to an owned path", async () => {
    const reply = await proxy(request("/dashboard"));
    expect(reply.status).toBe(307);
    expect(reply.headers.get("location")).toContain("/setup");
  });

  it("sends an owner who has not finished setup to /setup, whatever the client accepts", async () => {
    for (const method of ["GET", "HEAD"]) {
      for (const accept of ["text/markdown", "text/html", "text/markdown, text/html;q=0.1"]) {
        const reply = await proxy(request("/", { accept }, method));
        expect(reply.status, `${method} ${accept}`).toBe(307);
        expect(reply.headers.get("location"), `${method} ${accept}`).toContain("/setup");
      }
    }
  });

  it("still answers an anonymous markdown request for the homepage", async () => {
    vi.mocked(getToken).mockResolvedValue(null as never);
    const reply = await proxy(request("/", { accept: "text/markdown" }));
    expect(reply.status).toBe(200);
    expect(reply.headers.get("content-type")).toContain("text/markdown");
  });

  it("answers a finished owner's markdown request for the homepage", async () => {
    vi.mocked(getToken).mockResolvedValue({
      sub: "owner",
      role: "OWNER",
      setupCompletedAt: "2026-01-01T00:00:00Z",
    } as never);
    const reply = await proxy(request("/", { accept: "text/markdown" }));
    expect(reply.status).toBe(200);
    expect(reply.headers.get("content-type")).toContain("text/markdown");
  });

  it("keeps the setup gate on the data forms Next also routes to the proxy", async () => {
    for (const path of [
      "/index",
      "/index.json",
      "/dashboard.json",
      "/api.json",
      "/invite.json",
      "/compliance.json",
    ]) {
      const reply = await proxy(request(path));
      expect(reply.status, path).toBe(307);
      expect(reply.headers.get("location"), path).toContain("/setup");
    }
  });

  it("answers a markdown request for a marketing page before any gate", async () => {
    const reply = await proxy(request("/pricing", { accept: "text/markdown" }));
    expect(reply.status).toBe(200);
    expect(reply.headers.get("content-type")).toContain("text/markdown");
    expect(getToken).not.toHaveBeenCalled();
  });

  it("does not answer a markdown request for an owned path with markdown", async () => {
    const reply = await proxy(request("/dashboard", { accept: "text/markdown" }));
    expect(reply.headers.get("content-type") ?? "").not.toContain("text/markdown");
    expect(reply.status).toBe(307);
  });

  it("sends the iOS shell from the trial entry points to /login", async () => {
    for (const path of ["/start", "/trial"]) {
      const reply = await proxy(request(path, { "user-agent": `Mozilla ${IOS_SHELL_UA_TOKEN}` }));
      expect(reply.status, path).toBe(307);
      expect(reply.headers.get("location"), path).toContain("/login");
    }
  });
});
