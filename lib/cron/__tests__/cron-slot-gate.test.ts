/**
 * RA-8843 — a production route that skipped the slot gate could repeat a slot
 * the backup scheduler had already run. Derived from PRODUCTION_ENABLED, so a
 * newly enabled job fails here until it is gated.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest, NextResponse } from "next/server";

const gate = vi.hoisted(() => vi.fn());
vi.mock("@/lib/cron/cron-slots", () => ({ gateScheduledCall: gate }));
// Empty on purpose: a route that reaches its work without the gate fails.
vi.mock("@/lib/prisma", () => ({ prisma: {} }));

import { PRODUCTION_ENABLED } from "../production-schedule";

const SECRET = "fake-cron-secret-for-tests";
const METHODS = ["GET", "POST", "PUT", "PATCH", "DELETE"] as const;

type Handler = (request: NextRequest) => Promise<Response>;

function call(path: string, method: string, bearer?: string) {
  return new NextRequest(`http://localhost/api/cron/${path}`, {
    method,
    headers: bearer ? { authorization: `Bearer ${bearer}` } : {},
  });
}

beforeEach(() => {
  vi.stubEnv("CRON_SECRET", SECRET);
  vi.spyOn(console, "error").mockImplementation(() => {});
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  gate.mockReset();
});

describe("production slot gate (RA-8843)", () => {
  it("every enabled production route goes through the slot gate", async () => {
    expect(PRODUCTION_ENABLED.length).toBeGreaterThan(0);
    const ungated: string[] = [];
    for (const cron of PRODUCTION_ENABLED) {
      const route = (await import(
        /* @vite-ignore */ `@/app/api/cron/${cron.path}/route`
      )) as Partial<Record<(typeof METHODS)[number], Handler>>;
      const handlers = METHODS.filter((method) => route[method]);
      expect(handlers, cron.path).toContain("GET");

      // Every exported handler, so a POST that reaches the work is covered.
      for (const method of handlers) {
        gate.mockReset();
        const refusal = NextResponse.json({ status: "skipped" });
        gate.mockResolvedValue(refusal);

        const unauthorised = await route[method]!(call(cron.path, method));
        expect(unauthorised.status, `${method} ${cron.path}`).toBe(401);
        expect(gate, `${method} ${cron.path}`).not.toHaveBeenCalled();

        const response = await route[method]!(
          call(cron.path, method, SECRET),
        ).catch(() => null);
        const gated =
          response === refusal && gate.mock.calls[0]?.[1] === cron.path;
        if (!gated) ungated.push(`${method} ${cron.path}`);
      }
    }
    expect(ungated).toEqual([]);
  }, 180_000);
});
