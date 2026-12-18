import { readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { NextRequest } from "next/server";
import {
  KNOWN_APP_ROOTS,
  negotiatePublicMarkdown,
  prefersMarkdown,
} from "@/lib/agent/markdown-negotiation";
import { MARKDOWN_PATHS, markdownForPath } from "@/lib/agent/public-markdown";

describe("every published markdown page is negotiated", () => {
  it("answers each MARKDOWN_PATHS entry with its document, and HEAD with no body", () => {
    for (const pathname of MARKDOWN_PATHS) {
      const get = negotiatePublicMarkdown({ method: "GET", accept: "text/markdown", pathname });
      expect(get?.status, pathname).toBe(200);
      expect(get?.body, pathname).toBe(markdownForPath(pathname));
      const head = negotiatePublicMarkdown({ method: "HEAD", accept: "text/markdown", pathname });
      expect(head?.status, pathname).toBe(200);
      expect(head?.body, pathname).toBe("");
    }
    const missing = negotiatePublicMarkdown({
      method: "HEAD",
      accept: "text/markdown",
      pathname: "/no-such-page",
    });
    expect(missing?.status).toBe(404);
    expect(missing?.body).toBe("");
  });

  it("treats equal quality for markdown and HTML as a markdown request", () => {
    expect(prefersMarkdown("text/markdown, text/html")).toBe(true);
  });
});

describe("paths the app must own", () => {
  const OWNED = [
    "/api", "/auth", "/billing", "/capture", "/compliance", "/dashboard",
    "/invite", "/invoices", "/portal", "/reports", "/setup", "/sign", "/_next",
  ];
  it("never answer a markdown request with a document or a markdown 404", () => {
    for (const root of OWNED) {
      for (const pathname of [root, `${root}/x`, `${root}/x/y`]) {
        expect(
          negotiatePublicMarkdown({ method: "GET", accept: "text/markdown", pathname }),
          pathname,
        ).toBeNull();
      }
    }
  });
});

describe("prefersMarkdown", () => {
  it("is true for an explicit markdown request", () => {
    expect(prefersMarkdown("text/markdown")).toBe(true);
    expect(prefersMarkdown("text/markdown, text/html;q=0.8")).toBe(true);
  });

  it("is false for a browser and for a client that prefers HTML", () => {
    expect(prefersMarkdown(null)).toBe(false);
    expect(
      prefersMarkdown(
        "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
      ),
    ).toBe(false);
    expect(prefersMarkdown("text/html, text/markdown;q=0.1")).toBe(false);
    // q=0 means "not acceptable", even when HTML is refused too.
    expect(prefersMarkdown("text/markdown;q=0, text/html")).toBe(false);
    expect(prefersMarkdown("text/markdown;q=0, text/html;q=0")).toBe(false);
    expect(prefersMarkdown("text/markdown;q=0.5, text/*;q=1")).toBe(false);
    expect(prefersMarkdown("text/markdown, */*;q=0.8")).toBe(true);
  });
});

describe("markdown negotiation", () => {
  it("serves the homepage as markdown with Vary: Accept", () => {
    const result = negotiatePublicMarkdown({
      method: "GET",
      accept: "text/markdown",
      pathname: "/",
    });
    expect(result?.status).toBe(200);
    expect(result?.headers["Content-Type"]).toContain("text/markdown");
    expect(result?.headers.Vary).toBe("Accept");
    expect(result?.body.length).toBeGreaterThan(20);
    expect(result?.body).toContain("When to use RestoreAssist");
    expect(result?.body).toContain("https://restoreassist.app/start");
  });

  it("leaves an HTML request alone", () => {
    expect(
      negotiatePublicMarkdown({
        method: "GET",
        accept: "text/html",
        pathname: "/",
      }),
    ).toBeNull();
  });

  it("answers an unknown path with a markdown 404 that links to the agent guide", () => {
    const result = negotiatePublicMarkdown({
      method: "GET",
      accept: "text/markdown",
      pathname: "/__ora-404-probe-ymojdhwv",
    });
    expect(result?.status).toBe(404);
    expect(result?.headers["Content-Type"]).toContain("text/markdown");
    expect(result?.body).toContain("https://restoreassist.app/llms.txt");
    expect(result?.body.length).toBeGreaterThan(20);
  });

  it("lets policies and campaign rewrites keep their HTML", () => {
    for (const pathname of ["/privacy", "/terms", "/features-gallery", "/cost-calculator", "/30-in-30", "/teardown"]) {
      expect(
        negotiatePublicMarkdown({ method: "GET", accept: "text/markdown", pathname }),
        pathname,
      ).toBeNull();
    }
  });

  it("does not replace an API or a signed-in page", () => {
    expect(
      negotiatePublicMarkdown({
        method: "POST",
        accept: "text/markdown",
        pathname: "/api/mcp",
      }),
    ).toBeNull();
    expect(
      negotiatePublicMarkdown({
        method: "GET",
        accept: "text/markdown",
        pathname: "/dashboard",
      }),
    ).toBeNull();
  });

  it("has a document for every key public page", () => {
    for (const path of ["/", "/pricing", "/faq", "/about", "/mcp", "/start"]) {
      expect(markdownForPath(path), path).toContain("#");
    }
  });

  it("names every app route root, so a real page is not reported missing", () => {
    const appDir = join(process.cwd(), "app");
    const dirs = readdirSync(appDir).filter((name) => {
      if (name === "__tests__") return false;
      return statSync(join(appDir, name)).isDirectory();
    });
    for (const dir of dirs) {
      expect(KNOWN_APP_ROOTS.has(dir), dir).toBe(true);
    }
  });
});

describe("proxy markdown response", () => {
  it("returns markdown for the homepage and passes HTML through", async () => {
    const { proxy } = await import("@/proxy");
    const markdown = await proxy(
      new NextRequest("https://restoreassist.app/", {
        headers: { accept: "text/markdown" },
      }),
    );
    expect(markdown.status).toBe(200);
    expect(markdown.headers.get("content-type")).toContain("text/markdown");
    expect(markdown.headers.get("vary")).toBe("Accept");
    expect(await markdown.text()).toContain("When to use RestoreAssist");

    const html = await proxy(
      new NextRequest("https://restoreassist.app/", {
        headers: { accept: "text/html" },
      }),
    );
    expect(html.headers.get("content-type") ?? "").not.toContain("text/markdown");
    expect(html.headers.get("vary")?.toLowerCase()).toContain("accept");
    expect(html.headers.get("location")).toBeNull();
  });
});
