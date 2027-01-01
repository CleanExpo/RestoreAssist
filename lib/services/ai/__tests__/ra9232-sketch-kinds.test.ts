/**
 * RA-9232 kinds lost-refusal-status and invalid-usage in the sketch reader:
 * the primary read's billing disposition survives a successful backup read,
 * and unusable usage is reported as unknown, never as zero tokens.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/lib/services/ai/anthropic-gateway", () => ({ callAnthropic: vi.fn() }));

import { importSketchFromImage } from "../import-sketch-from-image";
import { callAnthropic } from "@/lib/services/ai/anthropic-gateway";
import { failedWithoutBilling } from "@/lib/ai/call-cost";

const args = { apiKey: "sk-ws", base64Image: "iVBORw0KGgo", mediaType: "image/jpeg" as const };
const rooms = {
  ok: true,
  data: {
    usage: { input_tokens: 1500, output_tokens: 200 },
    content: [{ type: "text", text: JSON.stringify({ rooms: [] }) }],
  },
} as never;

beforeEach(() => vi.mocked(callAnthropic).mockReset());

describe("kind lost-refusal-status", () => {
  it.each([
    [400, true],
    [413, true],
    [500, false],
  ])("a primary HTTP %i before a backup success is unbilled=%s", async (status, unbilled) => {
    vi.mocked(callAnthropic)
      .mockResolvedValueOnce({ ok: false, reason: "API_ERROR", detail: "x", cause: { status } } as never)
      .mockResolvedValueOnce(rooms);
    const r = await importSketchFromImage({ ...args, fallback: { apiKey: "sk-backup" } as never });
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.data.primaryFailure).toBeDefined();
    expect(failedWithoutBilling(r.data.primaryFailure!)).toBe(unbilled);
  });
});

describe("kind invalid-usage", () => {
  it("reports empty usage as unknown, not as zero tokens", async () => {
    vi.mocked(callAnthropic).mockResolvedValueOnce({
      ok: true,
      data: { usage: {}, content: [{ type: "text", text: JSON.stringify({ rooms: [] }) }] },
    } as never);
    const r = await importSketchFromImage(args);
    expect(r.ok).toBe(true);
    if (r.ok) expect(r.data.usage).toBeNull();
  });
});

describe("kind insufficient-hold", () => {
  it("the fixed sketch hold covers the worst case of one read", async () => {
    const { sketchReadWorstCaseUsd } = await import("../import-sketch-from-image");
    const { SKETCH_READ_HOLD_USD } = await import("@/lib/sketch/sketch-read-hold");
    expect(sketchReadWorstCaseUsd()).toBeGreaterThan(0.03);
    expect(SKETCH_READ_HOLD_USD).toBeGreaterThanOrEqual(sketchReadWorstCaseUsd());
  });
});
