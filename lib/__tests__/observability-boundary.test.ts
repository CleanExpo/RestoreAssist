/**
 * Server errors are captured at shared boundaries (instrumentation.ts and the
 * process), as one structured "[error]" line, with secret URL tokens removed.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { EventEmitter } from "node:events";

vi.mock("@/lib/prisma", () => ({ prisma: {} }));

import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
  buildClientErrorPayload,
  redactRoutePath,
  reportError,
} from "../observability";
import { installProcessErrorHandlers } from "../observability-process";
import { onRequestError } from "../../instrumentation";

afterEach(() => vi.restoreAllMocks());

function lastErrorLine(spy: ReturnType<typeof vi.spyOn>) {
  const call = spy.mock.calls.find((c) => c[0] === "[error]");
  expect(call).toBeDefined();
  return JSON.parse(String(call![1])) as Record<string, unknown>;
}

describe("reportError never throws", () => {
  it("logs a non-string stack as text with tokens removed", () => {
    const spy = vi.spyOn(console, "error").mockImplementation(() => {});
    const odd = new Error("boom");
    Object.defineProperty(odd, "stack", {
      value: { toString: () => "at /portal/REVIEWMARKER" },
    });
    expect(() => reportError(odd, { stage: "t" })).not.toThrow();
    expect(lastErrorLine(spy)).toMatchObject({
      message: "boom",
      stage: "t",
      stack: "at /portal/[token]",
    });
  });

  it("falls back to a fixed line when the value cannot be turned into text", () => {
    const spy = vi.spyOn(console, "error").mockImplementation(() => {});
    const hostile = {
      toString() {
        throw new Error("no text");
      },
    };
    expect(() => reportError(hostile, { stage: "t" })).not.toThrow();
    expect(lastErrorLine(spy)).toMatchObject({
      message: "error report could not be built",
      stage: "t",
    });
  });
});

describe("redactRoutePath", () => {
  it("removes the secret segment of token-gated routes and any query string", () => {
    expect(redactRoutePath("/portal/SECRETTOKEN")).toBe("/portal/[token]");
    expect(redactRoutePath("/sign/SECRETTOKEN?x=1")).toBe("/sign/[token]");
    expect(redactRoutePath("/capture/SECRETTOKEN/rooms")).toBe(
      "/capture/[token]/rooms",
    );
    expect(redactRoutePath("/invite/SECRETTOKEN")).toBe("/invite/[token]");
    expect(redactRoutePath("/invoices/public/SECRETTOKEN")).toBe(
      "/invoices/public/[token]",
    );
  });
  it("covers every token route under app/, page and API (review P1)", () => {
    for (const p of [
      "/portal/insurer/SECRETTOKEN",
      "/api/portal/SECRETTOKEN",
      "/api/capture/SECRETTOKEN/rooms",
      "/api/invites/SECRETTOKEN",
      "/api/authority-forms/sign/SECRETTOKEN",
      "/api/invoices/public/SECRETTOKEN",
    ]) {
      expect(redactRoutePath(p)).not.toContain("SECRETTOKEN");
    }
  });
  it("redacts any long opaque segment even on a route not in the list", () => {
    const opaque = "a".repeat(40);
    expect(redactRoutePath(`/some/new/${opaque}`)).toBe("/some/new/[token]");
    // an ordinary record id (25 characters) stays readable for debugging
    expect(redactRoutePath("/api/inspections/cm9abcdefghijklmnopqrstuv")).toBe(
      "/api/inspections/cm9abcdefghijklmnopqrstuv",
    );
  });
  it("leaves ordinary routes alone, minus the query", () => {
    expect(redactRoutePath("/api/inspections/abc/moisture?limit=5")).toBe(
      "/api/inspections/abc/moisture",
    );
  });
});

describe("onRequestError (instrumentation boundary)", () => {
  it("logs one structured line with method, route type and digest, and no URL token", async () => {
    const spy = vi.spyOn(console, "error").mockImplementation(() => {});
    const error = Object.assign(new Error("render failed"), { digest: "d123" });
    await onRequestError(
      error,
      { path: "/portal/SECRETTOKEN", method: "GET", headers: {} },
      {
        routerKind: "App Router",
        routePath: "/portal/[token]",
        routeType: "route",
        renderSource: undefined,
        revalidateReason: undefined,
      } as never,
    );
    const payload = lastErrorLine(spy);
    expect(payload).toMatchObject({
      message: "render failed",
      stage: "onRequestError",
      route: "/portal/[token]",
      method: "GET",
      routeType: "route",
      digest: "d123",
    });
    expect(JSON.stringify(spy.mock.calls)).not.toContain("SECRETTOKEN");
  });
});

describe("reportError scrubs tokens from message, stack and context", () => {
  it("never writes a token URL, even from an exception message", () => {
    const spy = vi.spyOn(console, "error").mockImplementation(() => {});
    const error = new Error(
      "fetch https://restoreassist.app/portal/SECRETTOKEN?x=1 failed",
    );
    reportError(error, { note: "see /sign/SECRETTOKEN" });
    const out = JSON.stringify(spy.mock.calls);
    expect(out).not.toContain("SECRETTOKEN");
    expect(out).toContain("[token]");
  });
});

describe("client error reports leave the browser scrubbed", () => {
  it("scrubs message, stack, context and url (review P1)", () => {
    const error = new Error("GET /portal/SECRETTOKEN failed");
    error.stack = "Error: at https://x.test/sign/SECRETTOKEN?a=1:1:1";
    const body = buildClientErrorPayload(
      error,
      { note: "/capture/SECRETTOKEN" },
      { origin: "https://restoreassist.app", pathname: "/invite/SECRETTOKEN" },
      "ua",
    );
    expect(JSON.stringify(body)).not.toContain("SECRETTOKEN");
    expect(body.url).toBe("https://restoreassist.app/invite/[token]");
  });
  it("the root error boundary sends no message, stack or full URL", () => {
    const src = readFileSync(
      join(process.cwd(), "app/global-error.tsx"),
      "utf8",
    );
    expect(src).not.toMatch(/error\.message|error\.stack|location\.href/);
  });
});

describe("installProcessErrorHandlers", () => {
  it("still installs when another listener (such as Next's own) exists", () => {
    const spy = vi.spyOn(console, "error").mockImplementation(() => {});
    const proc = new EventEmitter();
    proc.on("unhandledRejection", () => {});
    installProcessErrorHandlers(proc);
    proc.emit("unhandledRejection", new Error("lost promise"));
    expect(lastErrorLine(spy)).toMatchObject({ stage: "unhandledRejection" });
  });

  it("reports an unhandled rejection and an uncaught exception, and installs once", () => {
    const spy = vi.spyOn(console, "error").mockImplementation(() => {});
    const proc = new EventEmitter();
    installProcessErrorHandlers(proc);
    installProcessErrorHandlers(proc);
    expect(proc.listenerCount("unhandledRejection")).toBe(1);
    expect(proc.listenerCount("uncaughtExceptionMonitor")).toBe(1);

    proc.emit("unhandledRejection", new Error("lost promise"));
    expect(lastErrorLine(spy)).toMatchObject({
      message: "lost promise",
      stage: "unhandledRejection",
    });

    spy.mockClear();
    proc.emit("uncaughtExceptionMonitor", new Error("crash"), "uncaughtException");
    expect(lastErrorLine(spy)).toMatchObject({
      message: "crash",
      stage: "uncaughtException",
    });

    // null / undefined rejection values must not break the reporter
    expect(() => proc.emit("unhandledRejection", undefined)).not.toThrow();
    expect(() => proc.emit("unhandledRejection", null)).not.toThrow();
  });
});
