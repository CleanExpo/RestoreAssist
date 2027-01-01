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

function request(path: string, headers: Record<string, string> = {}, method = "GET") {
  const url = `http://test${path}`;
  const { pathname, search } = new URL(url);
  return {
    nextUrl: {
      pathname,
      origin: "http://test",
      clone: () => new URL(url),
      search,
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

  // Every gate must decide the same way for markdown as for HTML. The data
  // forms are the paths where the two once differed.
  it("gives a markdown request the same gate answer as HTML on every gated path and data form", async () => {
    const tokens = {
      "unfinished owner": { sub: "o", role: "OWNER" },
      "ended trial seat": { sub: "s", role: "USER", seatLocked: true, setupCompletedAt: "2026-01-01T00:00:00Z" },
      "signed out": null,
    };
    const paths = [
      "/dashboard", "/reports", "/compliance", "/sign", "/setup", "/api", "/invite",
    ].flatMap((path) => [path, `${path}.json`, `${path}/x`, `${path}/x.json`]);
    let redirects = 0;
    for (const [who, token] of Object.entries(tokens)) {
      vi.mocked(getToken).mockResolvedValue(token as never);
      for (const path of [...paths, "/index.json", "/signup.json"]) {
        const html = await proxy(request(path, { accept: "text/html" }));
        const markdown = await proxy(request(path, { accept: "text/markdown" }));
        expect(markdown.status, `${who} ${path}`).toBe(html.status);
        expect(markdown.headers.get("location"), `${who} ${path}`).toBe(html.headers.get("location"));
        if (html.status === 307) redirects += 1;
      }
    }
    // Guards the comparison itself: it proves nothing if no gate fired.
    expect(redirects).toBeGreaterThan(10);
    vi.mocked(getToken).mockResolvedValue(tokens["ended trial seat"] as never);
    const locked = await proxy(request("/dashboard.json", { accept: "text/markdown" }));
    expect(locked.headers.get("location")).toContain("/seat-required");
  });

  // Next routes a page's data form to the proxy as well. It is the same page,
  // so a gate that decides by path must not tell the two apart.
  it("gives a data form the same gate answer as its page", async () => {
    const done = { setupCompletedAt: "2026-01-01T00:00:00Z" };
    const tokens = {
      "signed out": null,
      "unfinished owner": { sub: "o", role: "OWNER" },
      "needs onboarding": { sub: "n", role: "OWNER", needsOnboarding: true, ...done },
      "cancelled plan": { sub: "c", role: "OWNER", subscriptionStatus: "CANCELED", ...done },
      "ended trial seat": { sub: "s", role: "USER", seatLocked: true, ...done },
      "active owner": { sub: "a", role: "OWNER", subscriptionStatus: "ACTIVE", ...done },
    };
    const target = (reply: Response) =>
      (reply.headers.get("location") ?? "").replace(/callbackUrl=.*/, "callbackUrl");
    const seen = new Set<string>();
    for (const [who, token] of Object.entries(tokens)) {
      vi.mocked(getToken).mockResolvedValue(token as never);
      for (const path of [
        "/dashboard", "/dashboard/x", "/reports", "/reports/x", "/compliance",
        "/compliance/x", "/setup", "/signup", "/sign/x",
      ]) {
        for (const accept of ["text/html", "text/markdown"]) {
          const page = await proxy(request(path, { accept }));
          for (const form of [
            `${path}.json`,
            `${path}.rsc`,
            `${path}.segments/_tree.segment.rsc`,
            // Next's adapter drops a trailing .rsc before the proxy runs.
            `${path}.segments/a/__PAGE__.segment`,
            `/_next/data/build${path}.json`,
            `/_next/data/build${path}`,
          ]) {
            const data = await proxy(request(form, { accept }));
            expect(data.status, `${who} ${form} ${accept}`).toBe(page.status);
            expect(target(data), `${who} ${form} ${accept}`).toBe(target(page));
          }
          if (page.status === 307) seen.add(new URL(target(page)).pathname);
        }
      }
    }
    // Guards the comparison itself: the sign-in, setup, onboarding, seat and
    // subscription gates must each have fired at least once.
    expect([...seen]).toEqual(
      expect.arrayContaining(["/login", "/setup", "/onboarding/account-type", "/seat-required"]),
    );
    expect(seen.size).toBeGreaterThan(4);
  });

  it("opens a shared report by its token in both forms, and neither without one", async () => {
    vi.mocked(getToken).mockResolvedValue(null as never);
    for (const path of [
      "/reports/r1/view",
      "/reports/r1/view.json",
      "/reports/r1/view.rsc",
      "/reports/r1/view.segments/_tree.segment.rsc",
    ]) {
      expect((await proxy(request(`${path}?token=t`))).status, path).toBe(200);
      for (const query of ["", "?token="]) {
        const held = await proxy(request(path + query));
        expect(held.status, path + query).toBe(307);
        expect(held.headers.get("location"), path + query).toContain("/login");
      }
    }
  });

  it("varies on Accept only where the answer can be markdown", async () => {
    vi.mocked(getToken).mockResolvedValue({
      sub: "a", role: "OWNER", subscriptionStatus: "ACTIVE", setupCompletedAt: "2026-01-01T00:00:00Z",
    } as never);
    for (const path of ["/", "/pricing", "/signup", "/no-such-page"]) {
      expect((await proxy(request(path))).headers.get("vary"), path).toBe("Accept");
    }
    for (const path of ["/dashboard", "/reports/r1/view?token=t", "/api/reports", "/sign/x", "/setup"]) {
      const reply = await proxy(request(path));
      expect(reply.status, path).toBe(200);
      expect(reply.headers.get("vary"), path).toBeNull();
    }
  });

  it("sends the iOS shell from the data forms of the home and sign-up pages to /login", async () => {
    for (const path of ["/index.json", "/signup.json"]) {
      const reply = await proxy(request(path, { "user-agent": `Mozilla ${IOS_SHELL_UA_TOKEN}` }));
      expect(reply.headers.get("location") ?? "", path).toContain("/login");
    }
  });

  // The MCP endpoint is public and reads no session. A cookie that happens to
  // travel with the call must not turn a product answer into a redirect or 402.
  it("lets any signed-in visitor call the public MCP endpoint, and only that endpoint", async () => {
    for (const token of [
      { sub: "o", role: "OWNER" },
      { sub: "s", role: "USER", seatLocked: true, setupCompletedAt: "2026-01-01T00:00:00Z" },
    ]) {
      vi.mocked(getToken).mockResolvedValue(token as never);
      const open = await proxy(
        request("/api/mcp", { "x-restoreassist-offline-owner": "someone" }, "POST"),
      );
      expect(open.status, token.sub).toBe(200);
      expect(open.headers.get("location"), token.sub).toBeNull();
      for (const path of ["/api/mcp/x", "/api/mcp-admin", "/api/reports"]) {
        const held = await proxy(request(path, {}, "POST"));
        expect([307, 402], `${token.sub} ${path}`).toContain(held.status);
      }
    }
  });

  it("keeps the host check and the baseline limit on the public MCP endpoint", async () => {
    vi.mocked(getToken).mockResolvedValue(null as never);
    process.env.ALLOWED_APP_HOSTS = "restoreassist.app";
    try {
      const wrongHost = await proxy(request("/api/mcp", { host: "origin.example" }, "POST"));
      expect(wrongHost.status).toBe(421);
    } finally {
      delete process.env.ALLOWED_APP_HOSTS;
    }
    const statuses: number[] = [];
    for (let i = 0; i < 121; i++) {
      const reply = await proxy(request("/api/mcp", { "x-forwarded-for": "203.0.113.77" }, "POST"));
      statuses.push(reply.status);
    }
    expect(statuses.filter((status) => status === 200)).toHaveLength(120);
    expect(statuses.at(-1)).toBe(429);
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

  it("redirects the iOS shell from the report check without forwarding campaign data", async () => {
    const reply = await proxy(request("/report-check?utm_source=facebook", {
      "user-agent": `Mozilla/5.0 (iPhone) ${IOS_SHELL_UA_TOKEN}`,
    }));
    expect(reply.status).toBe(307);
    expect(reply.headers.get("location")).toBe("http://test/login");
  });

  it("keeps the public report check available to ordinary iPhone Safari", async () => {
    const reply = await proxy(request("/report-check?utm_source=facebook", {
      "user-agent": "Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 Version/17.0 Mobile/15E148 Safari/604.1",
    }));
    expect(reply.status).toBe(200);
    expect(reply.headers.get("location")).toBeNull();
    expect(getToken).not.toHaveBeenCalled();
  });

  it("sends the iOS shell from the trial entry points to /login", async () => {
    for (const path of ["/start", "/trial"]) {
      const reply = await proxy(request(path, { "user-agent": `Mozilla ${IOS_SHELL_UA_TOKEN}` }));
      expect(reply.status, path).toBe(307);
      expect(reply.headers.get("location"), path).toContain("/login");
    }
  });
});
