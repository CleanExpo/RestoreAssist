/**
 * RA-9232 kinds insufficient-hold and invalid-usage for the lab PDF read.
 * A PDF page has no fixed token bound, so the reader counts the real input
 * before the paid call and refuses, unbilled, a document its hold can't cover.
 */
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

const { callAnthropic, countAnthropicInputTokens } = vi.hoisted(() => ({
  callAnthropic: vi.fn(),
  countAnthropicInputTokens: vi.fn(),
}));
vi.mock("@/lib/services/ai/anthropic-gateway", () => ({ callAnthropic, countAnthropicInputTokens }));

import { PDFDocument } from "pdf-lib";
import { extractLabReport, labReadHeldInputTokens, usageFromFailure } from "../extract";
import { failedWithoutBilling } from "@/lib/ai/call-cost";

let pdf: Buffer;
beforeAll(async () => {
  const doc = await PDFDocument.create();
  doc.addPage();
  pdf = Buffer.from(await doc.save());
});

const reply = (usage: unknown) => ({
  ok: true,
  data: { content: [{ type: "text", text: '{"document":{"title":null,"author":null,"reportDate":null},"facts":[]}' }], usage },
});

beforeEach(() => {
  callAnthropic.mockReset();
  countAnthropicInputTokens.mockReset().mockResolvedValue({ ok: true, data: 5000 });
});

describe("kind insufficient-hold: a dense PDF cannot spend past its hold", () => {
  it("refuses, before any paid call, a one-page PDF that counts 9000 input tokens", async () => {
    countAnthropicInputTokens.mockResolvedValue({ ok: true, data: 9000 });
    const held = labReadHeldInputTokens(1);
    expect(held).toBeLessThan(9000);
    const result = await extractLabReport({ apiKey: "k", pdf, pageCount: 1, maxInputTokens: held });
    expect(callAnthropic).not.toHaveBeenCalled();
    expect(result.ok).toBe(false);
    if (!result.ok) expect(failedWithoutBilling(result)).toBe(true);
  });

  it("refuses, unbilled, when the document cannot be counted", async () => {
    countAnthropicInputTokens.mockResolvedValue({ ok: false, reason: "API_ERROR", detail: "down" });
    const result = await extractLabReport({ apiKey: "k", pdf, pageCount: 1, maxInputTokens: labReadHeldInputTokens(1) });
    expect(callAnthropic).not.toHaveBeenCalled();
    expect(result.ok).toBe(false);
    if (!result.ok) expect(failedWithoutBilling(result)).toBe(true);
  });

  it("reads a document that fits its hold", async () => {
    callAnthropic.mockResolvedValue(reply({ input_tokens: 5000, output_tokens: 30 }));
    const result = await extractLabReport({ apiKey: "k", pdf, pageCount: 1, maxInputTokens: labReadHeldInputTokens(1) });
    expect(result.ok).toBe(true);
  });
});

describe("kind invalid-usage: unusable counters never price a read at $0", () => {
  it.each([
    ["empty", {}],
    ["negative", { input_tokens: -500, output_tokens: 2 }],
  ])("a successful read with %s usage reports no usage (charged at the hold)", async (_n, usage) => {
    callAnthropic.mockResolvedValue(reply(usage));
    const result = await extractLabReport({ apiKey: "k", pdf, pageCount: 1, maxInputTokens: labReadHeldInputTokens(1) });
    expect(result.ok).toBe(true);
    if (result.ok) expect(result.data.usage).toBeNull();
  });

  it("a failure carrying negative usage is not trusted", () => {
    expect(usageFromFailure({ usage: { inputTokens: -500, outputTokens: 2 } })).toBeNull();
  });
});
