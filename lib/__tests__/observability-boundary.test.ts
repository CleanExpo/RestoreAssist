/**
 * Server errors are captured at shared boundaries (instrumentation.ts and the
 * process), as one structured "[error]" line, with secret URL tokens removed.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { EventEmitter } from "node:events";

vi.mock("@/lib/prisma", () => ({ prisma: {} }));

import { installProcessErrorHandlers, redactRoutePath } from "../observability";
import { onRequestError } from "../../instrumentation";

afterEach(() => vi.restoreAllMocks());

function lastErrorLine(spy: ReturnType<typeof vi.spyOn>) {
  const call = spy.mock.calls.find((c) => c[0] === "[error]");
  expect(call).toBeDefined();
  return JSON.parse(String(call![1])) as Record<string, unknown>;
}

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

describe("installProcessErrorHandlers", () => {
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
  });
});
