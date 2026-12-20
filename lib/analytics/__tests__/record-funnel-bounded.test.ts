/**
 * A funnel write must never hold up sign-in. The page view and submit paths
 * stopped waiting after 400 ms; the Google and Apple sign-up path (lib/auth.ts)
 * waited with no limit. All of them now share one bounded writer.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

const create = vi.fn();
vi.mock("@/lib/prisma", () => ({ prisma: { publicFunnelEvent: { create: (...a: unknown[]) => create(...a) } } }));

import { FUNNEL_WRITE_BUDGET_MS, recordPublicFunnelEventWithin } from "../record-signup-funnel";

afterEach(() => {
  vi.useRealTimers();
  create.mockReset();
});

describe("bounded funnel write", () => {
  it("returns after the budget when the database hangs", async () => {
    vi.useFakeTimers();
    create.mockImplementation(() => new Promise(() => {}));
    let done = false;
    const p = recordPublicFunnelEventWithin({ eventName: "signup_succeeded", attribution: null }).then(() => {
      done = true;
    });
    await vi.advanceTimersByTimeAsync(FUNNEL_WRITE_BUDGET_MS - 1);
    expect(done).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    await p;
    expect(done).toBe(true);
    expect(FUNNEL_WRITE_BUDGET_MS).toBe(400);
  });

  it("is what the OAuth sign-up path uses", () => {
    const auth = readFileSync(join(__dirname, "..", "..", "auth.ts"), "utf8");
    expect(auth).toContain("recordPublicFunnelEventWithin(");
    expect(auth).not.toMatch(/await recordPublicFunnelEvent\(/);
  });
});
